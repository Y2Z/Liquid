// html2svg.js, the engine behind Liquid's vector snapshots.
//
// Runs inside of the page (in an isolated JavaScript world, which works even when JavaScript is disabled
// for the page, and can't be tampered with by the page's own scripts), walks the rendered page in CSS
// painting order, and produces a flat list of primitive shapes (rectangles, gradients, shadows, borders,
// lines, polygons, lines of text, deduplicated raster images) in document coordinates.
//
// This script does NOT produce any SVG markup itself: Liquid turns this list into SVG on its own,
// only ever writing out elements and attributes it knows to be harmless.
//
// Since some parts of the work are asynchronous (loading and rasterizing images), the result gets placed into
// window.lqdHtml2Svg (as a JSON string), for Liquid to pick it up once it's marked as done.

(() => {
    const state = window.lqdHtml2Svg = {
        done: false,
        result: null,
        error: null,
        stage: "init",
        pending: 0,
        finishNow: null,
    };

    try {
    const MAX_ITEMS = 500000;
    const MAX_IMAGE_SCALE = 2; // Raster images get embedded at up to 2x their displayed size
    const MAX_CANVAS_AREA = 16 * 1024 * 1024; // Cap offscreen canvas memory (~64 MB RGBA)
    const MAX_IFRAME_DEPTH = 8;
    const IMAGE_LOAD_TIMEOUT_MS = 5000;
    const TASKS_WAIT_TIMEOUT_MS = 15000;
    const SVG_NS = "http://www.w3.org/2000/svg";
    const XLINK_NS = "http://www.w3.org/1999/xlink";

    const devicePixelRatio = window.devicePixelRatio || 1;
    const CSS_WS_RE = /[ \t\n\f\r]/;
    const CSS_NON_WS_RE = /[^ \t\n\f\r]/;
    const CSS_WS_RUN_RE = /[ \t\n\f\r]+/g;

    let itemCount = 0;
    let skippedImageCount = 0;

    const clips = [];
    const clipIndexByKey = new Map();
    const images = [];
    const imageIndexByDataUrl = new Map();
    const gradients = [];
    const gradientIndexByKey = new Map();
    const pendingTasks = [];

    const imageLoadCache = new Map();
    const svgRasterCache = new Map();
    const imgRasterCache = new Map();
    const rangeByDoc = new WeakMap();

    let documentBounds = { x: 0, y: 0, w: 0, h: 0 };

    ////////////////////////////////////////////////////////////////////////////
    // Colors
    ////////////////////////////////////////////////////////////////////////////

    const colorCanvas = document.createElement("canvas");
    colorCanvas.width = colorCanvas.height = 1;
    const colorContext = colorCanvas.getContext("2d", { willReadFrequently: true });
    const colorCache = new Map();

    function round(n) {
        return Math.round(n * 100) / 100;
    }

    function roundAlpha(a) {
        return Math.round(Math.max(0, Math.min(1, a)) * 1000) / 1000;
    }

    function roundMatrix(m) {
        return [
            Math.round(m[0] * 10000) / 10000,
            Math.round(m[1] * 10000) / 10000,
            Math.round(m[2] * 10000) / 10000,
            Math.round(m[3] * 10000) / 10000,
            round(m[4]),
            round(m[5]),
        ];
    }

    // Returns [r, g, b, a] (0-255, 0-255, 0-255, 0-1), or null if invalid (or fully transparent unless allowTransparent)
    function parseColor(cssColor, allowTransparent = false) {
        if (!cssColor) {
            return null;
        }

        if (cssColor === "transparent") {
            return allowTransparent ? [0, 0, 0, 0] : null;
        }

        let color = colorCache.get(cssColor);

        if (color === undefined) {
            color = null;

            const match = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+)(%?))?\s*\)$/.exec(cssColor);

            if (match) {
                let alpha = (match[4] === undefined) ? 1 : parseFloat(match[4]);

                if (match[5] === "%") {
                    alpha /= 100;
                }

                color = [Math.round(+match[1]), Math.round(+match[2]), Math.round(+match[3]), roundAlpha(alpha)];
            } else {
                // Any other color syntax (e.g. oklch(), color(), named colors): validate via two-sentinel check,
                // then let the browser paint it and read the pixel back
                colorContext.fillStyle = "#010203";
                colorContext.fillStyle = cssColor;
                const probe1 = colorContext.fillStyle;
                colorContext.fillStyle = "#040506";
                colorContext.fillStyle = cssColor;
                const probe2 = colorContext.fillStyle;

                if (probe1 === probe2) {
                    colorContext.clearRect(0, 0, 1, 1);
                    colorContext.fillRect(0, 0, 1, 1);

                    const pixel = colorContext.getImageData(0, 0, 1, 1).data;
                    color = [pixel[0], pixel[1], pixel[2], roundAlpha(pixel[3] / 255)];
                }
            }

            colorCache.set(cssColor, color);
        }

        if (!color || (!allowTransparent && color[3] <= 0)) {
            return null;
        }

        return color;
    }

    ////////////////////////////////////////////////////////////////////////////
    // Geometry, Matrices, and Clips
    ////////////////////////////////////////////////////////////////////////////

    const IDENTITY_LINEAR = [1, 0, 0, 1];

    function isIdentityLinear(m) {
        return Math.abs(m[0] - 1) < 1e-4 && Math.abs(m[1]) < 1e-4 &&
               Math.abs(m[2]) < 1e-4 && Math.abs(m[3] - 1) < 1e-4;
    }

    function multiplyLinear(p, l) {
        return [
            p[0] * l[0] + p[2] * l[1],
            p[1] * l[0] + p[3] * l[1],
            p[0] * l[2] + p[2] * l[3],
            p[1] * l[2] + p[3] * l[3],
        ];
    }

    // Parses a CSS computed transform string into its 2D linear part [a, b, c, d], or null if non-affine 3D
    function parseTransformLinear(transformStr) {
        if (!transformStr || transformStr === "none") {
            return IDENTITY_LINEAR;
        }

        const m2d = /^matrix\(\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^)]+)\)$/.exec(transformStr);

        if (m2d) {
            return [parseFloat(m2d[1]), parseFloat(m2d[2]), parseFloat(m2d[3]), parseFloat(m2d[4])];
        }

        const m3d = /^matrix3d\(\s*([^)]+)\)$/.exec(transformStr);

        if (m3d) {
            const v = m3d[1].split(",").map((s) => parseFloat(s));

            if (v.length === 16 &&
                Math.abs(v[3]) < 1e-4 && Math.abs(v[7]) < 1e-4 &&
                Math.abs(v[11]) < 1e-4 && Math.abs(v[15] - 1) < 1e-4) {
                return [v[0], v[1], v[4], v[5]];
            }

            return null;
        }

        return IDENTITY_LINEAR;
    }

    function getTransformedBox(element, style, aabbRect, linear) {
        if (isIdentityLinear(linear)) {
            return { rect: aabbRect, transform: null };
        }

        let w = 0;
        let h = 0;

        if (typeof element.offsetWidth === "number" && (element.offsetWidth > 0 || element.offsetHeight > 0)) {
            w = element.offsetWidth;
            h = element.offsetHeight;
        } else {
            const cssW = parseFloat(style.width);
            const cssH = parseFloat(style.height);

            if (cssW > 0 && cssH > 0) {
                if (style.boxSizing === "border-box") {
                    w = cssW;
                    h = cssH;
                } else {
                    const b = getBorderWidths(style);
                    const p = getPaddings(style);
                    w = cssW + b.left + b.right + p.left + p.right;
                    h = cssH + b.top + b.bottom + p.top + p.bottom;
                }
            }
        }

        if (w <= 0 || h <= 0) {
            return { rect: aabbRect, transform: null };
        }

        const [a, b, c, d] = linear;
        const expectedW = Math.abs(a) * w + Math.abs(c) * h;
        const expectedH = Math.abs(b) * w + Math.abs(d) * h;

        // Sanity-check that offsetWidth/offsetHeight actually corresponds to this element's AABB
        if (Math.abs(expectedW - aabbRect.w) > Math.max(4, aabbRect.w * 0.1) ||
            Math.abs(expectedH - aabbRect.h) > Math.max(4, aabbRect.h * 0.1)) {
            return { rect: aabbRect, transform: null };
        }

        // For any 2D affine transform, the AABB center equals the transformed local center (w/2, h/2)
        const cx = aabbRect.x + aabbRect.w / 2;
        const cy = aabbRect.y + aabbRect.h / 2;
        const tx = cx - (a * (w / 2) + c * (h / 2));
        const ty = cy - (b * (w / 2) + d * (h / 2));

        return {
            rect: { x: 0, y: 0, w: w, h: h },
            transform: roundMatrix([a, b, c, d, tx, ty]),
        };
    }

    // Converts a client rect into document coordinates (accounting for iframe offset and scroll)
    function toDocumentRect(rect, context) {
        return {
            x: rect.left + context.offsetX,
            y: rect.top + context.offsetY,
            w: rect.width,
            h: rect.height,
        };
    }

    function intersectRects(a, b) {
        const x = Math.max(a.x, b.x);
        const y = Math.max(a.y, b.y);
        const right = Math.min(a.x + a.w, b.x + b.w);
        const bottom = Math.min(a.y + a.h, b.y + b.h);

        return { x: x, y: y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
    }

    function rectsOverlap(a, b) {
        return a.w > 0 && a.h > 0 && b.w > 0 && b.h > 0 &&
               a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    }

    function getClipBounds(clipIndex) {
        return (clipIndex < 0) ? null : clips[clipIndex].bounds;
    }

    function addClip(parentClipIndex, rect, radii = null) {
        const parentClip = (parentClipIndex >= 0) ? clips[parentClipIndex] : null;
        const hasRadii = Boolean(radii && radii.some((r) => r > 0));
        const bounds = (parentClip) ? intersectRects(parentClip.bounds, rect) : rect;

        // If neither this clip nor the parent is rounded, collapse into a single flat rectangular clip
        let actualRect = rect;
        let actualParent = parentClipIndex;

        if (!hasRadii && (!parentClip || !parentClip.hasRadii)) {
            actualRect = bounds;
            actualParent = -1;
        } else if (parentClip && !parentClip.hasRadii &&
                   rect.x >= parentClip.bounds.x && rect.y >= parentClip.bounds.y &&
                   rect.x + rect.w <= parentClip.bounds.x + parentClip.bounds.w &&
                   rect.y + rect.h <= parentClip.bounds.y + parentClip.bounds.h) {
            // Rounded clip completely contained inside a rectangular parent needs no parent chain
            actualParent = -1;
        }

        const rData = [round(actualRect.x), round(actualRect.y), round(actualRect.w), round(actualRect.h)];
        const key = actualParent + "|" + rData.join(",") + "|" + (hasRadii ? radii.join(",") : "");

        let index = clipIndexByKey.get(key);

        if (index === undefined) {
            index = clips.length;
            clips.push({
                bounds: bounds,
                hasRadii: hasRadii || Boolean(parentClip && parentClip.hasRadii),
                data: {
                    rect: rData,
                    radii: hasRadii ? radii : null,
                    parent: actualParent,
                },
            });
            clipIndexByKey.set(key, index);
        }

        return index;
    }

    // Tells whether a rectangle (in document space) would be visible at all
    function isWorthPainting(aabbRect, context) {
        if (aabbRect.w <= 0 || aabbRect.h <= 0) {
            return false;
        }

        if (documentBounds.w > 0 && documentBounds.h > 0 && !rectsOverlap(aabbRect, documentBounds)) {
            return false;
        }

        const clipBounds = getClipBounds(context.clip);

        return !clipBounds || rectsOverlap(aabbRect, clipBounds);
    }

    function getBorderWidths(style) {
        return {
            top: parseFloat(style.borderTopWidth) || 0,
            right: parseFloat(style.borderRightWidth) || 0,
            bottom: parseFloat(style.borderBottomWidth) || 0,
            left: parseFloat(style.borderLeftWidth) || 0,
        };
    }

    function getPaddings(style) {
        return {
            top: parseFloat(style.paddingTop) || 0,
            right: parseFloat(style.paddingRight) || 0,
            bottom: parseFloat(style.paddingBottom) || 0,
            left: parseFloat(style.paddingLeft) || 0,
        };
    }

    function shrinkRect(rect, edges) {
        return {
            x: rect.x + edges.left,
            y: rect.y + edges.top,
            w: Math.max(0, rect.w - edges.left - edges.right),
            h: Math.max(0, rect.h - edges.top - edges.bottom),
        };
    }

    // Returns corner radii as [top-left, top-right, bottom-right, bottom-left] (circular only), or null if none
    function getRadii(style, rect) {
        function parseRadius(value) {
            const first = String(value).trim().split(/\s+/)[0];

            if (first.endsWith("%")) {
                return parseFloat(first) / 100 * Math.min(rect.w, rect.h);
            }

            return parseFloat(first) || 0;
        }

        const radii = [
            parseRadius(style.borderTopLeftRadius),
            parseRadius(style.borderTopRightRadius),
            parseRadius(style.borderBottomRightRadius),
            parseRadius(style.borderBottomLeftRadius),
        ];

        if (radii.every((r) => r <= 0)) {
            return null;
        }

        return clampRadii(radii, rect);
    }

    function clampRadii(radii, rect) {
        if (!radii) {
            return null;
        }

        // Scale radii down if they overlap (the same way browsers do)
        const factor = Math.min(
            1,
            rect.w / Math.max(radii[0] + radii[1], 1e-6),
            rect.w / Math.max(radii[3] + radii[2], 1e-6),
            rect.h / Math.max(radii[0] + radii[3], 1e-6),
            rect.h / Math.max(radii[1] + radii[2], 1e-6),
        );

        const clamped = radii.map((r) => round(Math.max(0, r * factor)));

        return clamped.some((r) => r > 0) ? clamped : null;
    }

    function insetRadii(radii, inset) {
        if (!radii) {
            return null;
        }

        const result = radii.map((r) => round(Math.max(0, r - inset)));

        return result.some((r) => r > 0) ? result : null;
    }

    function insetRadiiByEdges(radii, edges, innerRect) {
        if (!radii) {
            return null;
        }

        const adjusted = [
            Math.max(0, radii[0] - Math.max(edges.top, edges.left)),
            Math.max(0, radii[1] - Math.max(edges.top, edges.right)),
            Math.max(0, radii[2] - Math.max(edges.bottom, edges.right)),
            Math.max(0, radii[3] - Math.max(edges.bottom, edges.left)),
        ];

        return clampRadii(adjusted, innerRect);
    }

    function expandRadii(radii, spread, targetRect) {
        if (!radii) {
            return null;
        }

        const expanded = radii.map((r) => (r > 0 ? Math.max(0, r + spread) : 0));

        return clampRadii(expanded, targetRect);
    }

    function rectData(rect) {
        return [round(rect.x), round(rect.y), round(rect.w), round(rect.h)];
    }

    // Checks legacy CSS clip: rect(t, r, b, l) and clip-path: inset(...)
    function getElementCssClip(style, aabbRect) {
        let clipRect = null;
        let clipRadii = null;

        // Legacy CSS `clip: rect(top, right, bottom, left)` (only applies to positioned elements)
        if ((style.position === "absolute" || style.position === "fixed") && style.clip && style.clip.startsWith("rect(")) {
            const match = /^rect\(\s*([^,\s]+)[,\s]+([^,\s]+)[,\s]+([^,\s]+)[,\s]+([^)\s]+)\s*\)$/.exec(style.clip);

            if (match) {
                const top = (match[1] === "auto") ? 0 : parseFloat(match[1]) || 0;
                const right = (match[2] === "auto") ? aabbRect.w : parseFloat(match[2]) || 0;
                const bottom = (match[3] === "auto") ? aabbRect.h : parseFloat(match[3]) || 0;
                const left = (match[4] === "auto") ? 0 : parseFloat(match[4]) || 0;

                clipRect = {
                    x: aabbRect.x + left,
                    y: aabbRect.y + top,
                    w: Math.max(0, right - left),
                    h: Math.max(0, bottom - top),
                };
            }
        }

        // CSS `clip-path: inset(...)` (widely used for modern .sr-only / visually-hidden & rounded clips)
        if (style.clipPath && style.clipPath.startsWith("inset(")) {
            const inner = style.clipPath.slice(6, -1).trim();
            const [insetPart, roundPart] = inner.split(/\bround\b/i);
            const tokens = insetPart.trim().split(/\s+/).filter(Boolean);

            if (tokens.length >= 1 && tokens.length <= 4) {
                const top = resolveLength(tokens[0], aabbRect.h);
                const right = resolveLength(tokens[1] !== undefined ? tokens[1] : tokens[0], aabbRect.w);
                const bottom = resolveLength(tokens[2] !== undefined ? tokens[2] : tokens[0], aabbRect.h);
                const left = resolveLength(tokens[3] !== undefined ? tokens[3] : (tokens[1] !== undefined ? tokens[1] : tokens[0]), aabbRect.w);

                const insetBox = {
                    x: aabbRect.x + left,
                    y: aabbRect.y + top,
                    w: Math.max(0, aabbRect.w - left - right),
                    h: Math.max(0, aabbRect.h - top - bottom),
                };

                clipRect = clipRect ? intersectRects(clipRect, insetBox) : insetBox;

                if (roundPart) {
                    const rTokens = roundPart.trim().split(/\s+/).filter(Boolean);
                    const minDim = Math.min(insetBox.w, insetBox.h);
                    const r0 = rTokens[0] || "0";
                    const r1 = rTokens[1] !== undefined ? rTokens[1] : r0;
                    const r2 = rTokens[2] !== undefined ? rTokens[2] : r0;
                    const r3 = rTokens[3] !== undefined ? rTokens[3] : r1;
                    const rVals = [
                        resolveLength(r0, minDim),
                        resolveLength(r1, minDim),
                        resolveLength(r2, minDim),
                        resolveLength(r3, minDim),
                    ];
                    clipRadii = clampRadii(rVals, insetBox);
                }
            }
        }

        return clipRect ? { rect: clipRect, radii: clipRadii } : null;
    }

    ////////////////////////////////////////////////////////////////////////////
    // Items, Images, and Gradients Tables
    ////////////////////////////////////////////////////////////////////////////

    function pushItem(item, context) {
        if (itemCount >= MAX_ITEMS) {
            throw new Error("Page is too complex");
        }

        itemCount++;
        item.clip = context.clip;
        item.opacity = roundAlpha(context.opacity);

        if (context.transform) {
            item.transform = context.transform;
        }

        context.target.push(item);

        return item;
    }

    function registerImage(dataUrl) {
        if (!dataUrl || !/^data:image\/(png|jpeg);base64,/.test(dataUrl)) {
            return -1;
        }

        let index = imageIndexByDataUrl.get(dataUrl);

        if (index === undefined) {
            index = images.length;
            images.push(dataUrl);
            imageIndexByDataUrl.set(dataUrl, index);
        }

        return index;
    }

    function registerGradient(gradientData) {
        const key = JSON.stringify(gradientData);
        let index = gradientIndexByKey.get(key);

        if (index === undefined) {
            index = gradients.length;
            gradients.push(gradientData);
            gradientIndexByKey.set(key, index);
        }

        return index;
    }

    ////////////////////////////////////////////////////////////////////////////
    // CSS Parsing Helpers (Lists, Lengths, Gradients, Box Shadows)
    ////////////////////////////////////////////////////////////////////////////

    // Splits a comma-separated CSS list, ignoring commas inside of parentheses and quotes
    function splitCssList(value) {
        const parts = [];
        let depth = 0;
        let quote = null;
        let escaped = false;
        let current = "";

        for (const character of String(value)) {
            if (escaped) {
                current += character;
                escaped = false;
                continue;
            }

            if (character === "\\") {
                current += character;
                escaped = true;
                continue;
            }

            if (quote) {
                if (character === quote) {
                    quote = null;
                }
                current += character;
                continue;
            }

            if (character === "\"" || character === "'") {
                quote = character;
                current += character;
                continue;
            }

            if (character === "(") {
                depth++;
            } else if (character === ")" && depth > 0) {
                depth--;
            }

            if (character === "," && depth === 0) {
                parts.push(current.trim());
                current = "";
            } else {
                current += character;
            }
        }

        parts.push(current.trim());

        return parts;
    }

    // Splits space-separated CSS tokens while keeping parenthesized expressions together
    function splitCssTokens(value) {
        const tokens = [];
        let depth = 0;
        let current = "";

        for (const character of String(value).trim()) {
            if (character === "(") {
                depth++;
            } else if (character === ")" && depth > 0) {
                depth--;
            }

            if (depth === 0 && /\s/.test(character)) {
                if (current) {
                    tokens.push(current);
                    current = "";
                }
            } else {
                current += character;
            }
        }

        if (current) {
            tokens.push(current);
        }

        return tokens;
    }

    const NUM_PATTERN = "-?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?";
    const PX_RE = new RegExp("^(" + NUM_PATTERN + ")px$", "i");
    const PCT_RE = new RegExp("^(" + NUM_PATTERN + ")%$", "i");
    const CALC_PCT_PX_RE = new RegExp("^calc\\(\\s*(" + NUM_PATTERN + ")%\\s*([+-])\\s*(" + NUM_PATTERN + ")px\\s*\\)$", "i");
    const CALC_PX_PCT_RE = new RegExp("^calc\\(\\s*(" + NUM_PATTERN + ")px\\s*([+-])\\s*(" + NUM_PATTERN + ")%\\s*\\)$", "i");

    // Resolves a length such as "10px", "50%", "center", or "calc(100% - 10px)" against the given size
    function resolveLength(value, size) {
        value = String(value).trim().toLowerCase();

        if (value === "left" || value === "top") {
            return 0;
        }
        if (value === "center") {
            return size * 0.5;
        }
        if (value === "right" || value === "bottom") {
            return size;
        }

        let match = PX_RE.exec(value);
        if (match) {
            return parseFloat(match[1]);
        }

        match = PCT_RE.exec(value);
        if (match) {
            return parseFloat(match[1]) / 100 * size;
        }

        match = CALC_PCT_PX_RE.exec(value);
        if (match) {
            const offset = parseFloat(match[3]) * ((match[2] === "-") ? -1 : 1);
            return parseFloat(match[1]) / 100 * size + offset;
        }

        match = CALC_PX_PCT_RE.exec(value);
        if (match) {
            const pct = parseFloat(match[3]) * ((match[2] === "-") ? -1 : 1);
            return parseFloat(match[1]) + pct / 100 * size;
        }

        return 0;
    }

    function parseAngleToRadians(token) {
        const match = new RegExp("^(" + NUM_PATTERN + ")(deg|rad|grad|turn)$", "i").exec(token.trim());

        if (!match) {
            return null;
        }

        const value = parseFloat(match[1]);
        const unit = match[2].toLowerCase();

        switch (unit) {
            case "deg":  return value * Math.PI / 180;
            case "rad":  return value;
            case "grad": return value * Math.PI / 200;
            case "turn": return value * Math.PI * 2;
            default:     return null;
        }
    }

    function parseGradientStops(stopStrings, lineLength, isRepeating) {
        const rawStops = [];

        for (const str of stopStrings) {
            const tokens = splitCssTokens(str);

            if (tokens.length === 0) {
                continue;
            }

            // Color stop (allow fully transparent stops like `transparent` or `rgba(0,0,0,0)`)
            const color = parseColor(tokens[0], true);

            if (!color) {
                continue;
            }

            const positions = [];

            for (let i = 1; i < tokens.length; i++) {
                const tok = tokens[i];

                if (PCT_RE.test(tok)) {
                    positions.push(parseFloat(tok) / 100);
                } else if (PX_RE.test(tok)) {
                    positions.push(lineLength > 0 ? parseFloat(tok) / lineLength : 0);
                } else if (tok.startsWith("calc(")) {
                    positions.push(lineLength > 0 ? resolveLength(tok, lineLength) / lineLength : 0);
                }
            }

            if (positions.length === 0) {
                rawStops.push({ offset: null, color: color });
            } else {
                for (const pos of positions) {
                    rawStops.push({ offset: pos, color: color });
                }
            }
        }

        if (rawStops.length < 2) {
            return null;
        }

        if (rawStops[0].offset === null) {
            rawStops[0].offset = 0;
        }

        if (rawStops[rawStops.length - 1].offset === null) {
            rawStops[rawStops.length - 1].offset = 1;
        }

        // Clamp monotonically and evenly interpolate missing intermediate stop offsets
        let maxSoFar = rawStops[0].offset;

        for (let i = 1; i < rawStops.length; i++) {
            if (rawStops[i].offset !== null) {
                if (rawStops[i].offset < maxSoFar) {
                    rawStops[i].offset = maxSoFar;
                } else {
                    maxSoFar = rawStops[i].offset;
                }
            }
        }

        let i = 0;
        while (i < rawStops.length) {
            if (rawStops[i].offset === null) {
                const startIdx = i - 1;
                let endIdx = i;

                while (endIdx < rawStops.length && rawStops[endIdx].offset === null) {
                    endIdx++;
                }

                const startOff = rawStops[startIdx].offset;
                const endOff = rawStops[endIdx].offset;
                const span = endIdx - startIdx;

                for (let k = 1; k < span; k++) {
                    rawStops[startIdx + k].offset = startOff + (endOff - startOff) * (k / span);
                }

                i = endIdx;
            } else {
                i++;
            }
        }

        let resolved = rawStops;

        if (isRepeating) {
            const first = resolved[0].offset;
            const last = resolved[resolved.length - 1].offset;
            const period = last - first;

            if (period > 0.01 && period < 1) {
                const repeated = [];
                const startCycle = Math.floor((0 - first) / period);
                const endCycle = Math.ceil((1 - first) / period);

                for (let c = startCycle; c <= endCycle && repeated.length < 64; c++) {
                    for (const stop of resolved) {
                        const off = stop.offset + c * period;
                        if (off >= -0.05 && off <= 1.05) {
                            repeated.push({ offset: Math.max(0, Math.min(1, off)), color: stop.color });
                        }
                    }
                }

                if (repeated.length >= 2) {
                    resolved = repeated;
                }
            }
        }

        if (resolved.every((stop) => stop.color[3] <= 0)) {
            return null;
        }

        return resolved.map((stop) => ({
            offset: roundAlpha(stop.offset),
            color: stop.color,
        }));
    }

    function parseCssGradient(layer, box) {
        const match = /^(repeating-)?(linear|radial)-gradient\(([\s\S]*)\)$/i.exec(layer.trim());

        if (!match || box.w <= 0 || box.h <= 0) {
            return null;
        }

        const isRepeating = Boolean(match[1]);
        const kind = match[2].toLowerCase();
        const args = splitCssList(match[3]);

        if (args.length < 2) {
            return null;
        }

        if (kind === "linear") {
            let angleRad = Math.PI; // Default: to bottom (180deg)
            let stopStartIndex = 0;
            const first = args[0].trim().replace(/\bin\s+[\w-]+(\s+(shorter|longer|increasing|decreasing)\s+hue)?\b/i, "").trim();
            const parsedAngle = parseAngleToRadians(first);

            if (parsedAngle !== null) {
                angleRad = parsedAngle;
                stopStartIndex = 1;
            } else if (/^to\s+/i.test(first)) {
                const words = first.toLowerCase().split(/\s+/).slice(1);
                const hasTop = words.includes("top");
                const hasBottom = words.includes("bottom");
                const hasLeft = words.includes("left");
                const hasRight = words.includes("right");

                if (hasTop && hasRight) {
                    angleRad = Math.atan2(box.h, box.w);
                } else if (hasBottom && hasRight) {
                    angleRad = Math.PI - Math.atan2(box.h, box.w);
                } else if (hasBottom && hasLeft) {
                    angleRad = Math.PI + Math.atan2(box.h, box.w);
                } else if (hasTop && hasLeft) {
                    angleRad = 2 * Math.PI - Math.atan2(box.h, box.w);
                } else if (hasTop) {
                    angleRad = 0;
                } else if (hasRight) {
                    angleRad = Math.PI / 2;
                } else if (hasBottom) {
                    angleRad = Math.PI;
                } else if (hasLeft) {
                    angleRad = 3 * Math.PI / 2;
                }

                stopStartIndex = 1;
            }

            const ux = Math.sin(angleRad);
            const uy = -Math.cos(angleRad);
            const lineLength = Math.abs(box.w * ux) + Math.abs(box.h * uy);
            const stops = parseGradientStops(args.slice(stopStartIndex), lineLength, isRepeating);

            if (!stops) {
                return null;
            }

            const cx = box.x + box.w / 2;
            const cy = box.y + box.h / 2;
            const halfLen = lineLength / 2;

            return {
                type: "linear",
                x1: round(cx - halfLen * ux),
                y1: round(cy - halfLen * uy),
                x2: round(cx + halfLen * ux),
                y2: round(cy + halfLen * uy),
                stops: stops,
            };
        }

        // Radial gradient
        let stopStartIndex = 0;
        let cx = box.w / 2;
        let cy = box.h / 2;
        let sizeKeyword = "farthest-corner";
        let explicitRadius = null;

        const first = args[0].trim();

        if (!parseColor(splitCssTokens(first)[0], true)) {
            stopStartIndex = 1;
            const [shapeSizePart, posPart] = first.split(/\bat\b/i);

            if (posPart) {
                const posTokens = splitCssTokens(posPart);
                if (posTokens.length >= 1) {
                    cx = resolveLength(posTokens[0], box.w);
                }
                if (posTokens.length >= 2) {
                    cy = resolveLength(posTokens[1], box.h);
                }
            }

            if (shapeSizePart) {
                const tokens = splitCssTokens(shapeSizePart);
                for (const tok of tokens) {
                    const lower = tok.toLowerCase();
                    if (["closest-side", "farthest-side", "closest-corner", "farthest-corner"].includes(lower)) {
                        sizeKeyword = lower;
                    } else if (PX_RE.test(tok) || PCT_RE.test(tok)) {
                        explicitRadius = resolveLength(tok, Math.max(box.w, box.h));
                    }
                }
            }
        }

        const dxLeft = Math.abs(cx);
        const dxRight = Math.abs(box.w - cx);
        const dyTop = Math.abs(cy);
        const dyBottom = Math.abs(box.h - cy);
        let radius;

        if (explicitRadius !== null && explicitRadius > 0) {
            radius = explicitRadius;
        } else if (sizeKeyword === "closest-side") {
            radius = Math.min(dxLeft, dxRight, dyTop, dyBottom);
        } else if (sizeKeyword === "farthest-side") {
            radius = Math.max(dxLeft, dxRight, dyTop, dyBottom);
        } else if (sizeKeyword === "closest-corner") {
            radius = Math.hypot(Math.min(dxLeft, dxRight), Math.min(dyTop, dyBottom));
        } else {
            radius = Math.hypot(Math.max(dxLeft, dxRight), Math.max(dyTop, dyBottom));
        }

        if (!(radius > 0)) {
            return null;
        }

        const stops = parseGradientStops(args.slice(stopStartIndex), radius, isRepeating);

        if (!stops) {
            return null;
        }

        return {
            type: "radial",
            cx: round(box.x + cx),
            cy: round(box.y + cy),
            r: round(radius),
            stops: stops,
        };
    }

    // Parses CSS box-shadow string into an array of { inset, ox, oy, blur, spread, color }
    function parseBoxShadows(boxShadowStr) {
        if (!boxShadowStr || boxShadowStr === "none") {
            return [];
        }

        const result = [];

        for (const part of splitCssList(boxShadowStr)) {
            const tokens = splitCssTokens(part);
            let inset = false;
            let color = null;
            const lengths = [];

            for (const tok of tokens) {
                if (tok === "inset") {
                    inset = true;
                } else if (PX_RE.test(tok)) {
                    lengths.push(parseFloat(tok));
                } else {
                    const parsed = parseColor(tok);
                    if (parsed) {
                        color = parsed;
                    }
                }
            }

            if (color && lengths.length >= 2) {
                result.push({
                    inset: inset,
                    ox: lengths[0],
                    oy: lengths[1],
                    blur: Math.max(0, lengths[2] || 0),
                    spread: lengths[3] || 0,
                    color: color,
                });
            }
        }

        return result;
    }

    ////////////////////////////////////////////////////////////////////////////
    // Backgrounds, Shadows, and Borders
    ////////////////////////////////////////////////////////////////////////////

    function paintOuterBoxShadows(shadows, rect, radii, aabbRect, context) {
        // Painted bottom-to-top (reverse of CSS order)
        for (let i = shadows.length - 1; i >= 0; i--) {
            const s = shadows[i];

            if (s.inset) {
                continue;
            }

            const shadowRect = {
                x: rect.x + s.ox - s.spread,
                y: rect.y + s.oy - s.spread,
                w: rect.w + s.spread * 2,
                h: rect.h + s.spread * 2,
            };

            if (shadowRect.w <= 0 || shadowRect.h <= 0) {
                continue;
            }

            const pad = Math.abs(s.spread) + s.blur * 2 + Math.abs(s.ox) + Math.abs(s.oy);
            const shadowAabb = {
                x: aabbRect.x - pad,
                y: aabbRect.y - pad,
                w: aabbRect.w + pad * 2,
                h: aabbRect.h + pad * 2,
            };

            if (!isWorthPainting(shadowAabb, context)) {
                continue;
            }

            const item = {
                type: "rect",
                rect: rectData(shadowRect),
                fill: s.color,
                radii: expandRadii(radii, s.spread, shadowRect),
            };

            if (s.blur > 0) {
                item.blur = round(s.blur / 2);
            }

            pushItem(item, context);
        }
    }

    function paintInsetBoxShadows(shadows, rect, borders, radii, aabbRect, context) {
        const insetShadows = shadows.filter((s) => s.inset);

        if (insetShadows.length === 0 || !isWorthPainting(aabbRect, context)) {
            return;
        }

        const paddingRect = shrinkRect(rect, borders);

        if (paddingRect.w <= 0 || paddingRect.h <= 0) {
            return;
        }

        const innerRadii = insetRadiiByEdges(radii, borders, paddingRect);
        const clipContext = (context.transform)
            ? context
            : { ...context, clip: addClip(context.clip, paddingRect, innerRadii) };

        for (let i = insetShadows.length - 1; i >= 0; i--) {
            const s = insetShadows[i];

            // Common crisp inset ring: inset 0 0 0 <spread> <color>
            if (s.ox === 0 && s.oy === 0 && s.blur === 0 && s.spread > 0) {
                const width = Math.min(s.spread, paddingRect.w / 2, paddingRect.h / 2);
                const inset = width / 2;
                const strokeRect = {
                    x: paddingRect.x + inset,
                    y: paddingRect.y + inset,
                    w: paddingRect.w - width,
                    h: paddingRect.h - width,
                };

                if (strokeRect.w > 0 && strokeRect.h > 0) {
                    pushItem({
                        type: "border",
                        rect: rectData(strokeRect),
                        width: round(width),
                        color: s.color,
                        dash: "solid",
                        radii: insetRadii(innerRadii, inset),
                    }, clipContext);
                } else {
                    pushItem({
                        type: "rect",
                        rect: rectData(paddingRect),
                        fill: s.color,
                        radii: innerRadii,
                    }, clipContext);
                }
            } else if (s.blur === 0 && s.spread === 0 && (s.ox !== 0 || s.oy !== 0)) {
                // Crisp directional inset shadow (e.g. inset 0 1px 0 rgba(255,255,255,0.2))
                if (s.oy > 0) {
                    pushItem({
                        type: "rect",
                        rect: rectData({ x: paddingRect.x, y: paddingRect.y, w: paddingRect.w, h: Math.min(s.oy, paddingRect.h) }),
                        fill: s.color,
                        radii: null,
                    }, clipContext);
                } else if (s.oy < 0) {
                    const h = Math.min(-s.oy, paddingRect.h);
                    pushItem({
                        type: "rect",
                        rect: rectData({ x: paddingRect.x, y: paddingRect.y + paddingRect.h - h, w: paddingRect.w, h: h }),
                        fill: s.color,
                        radii: null,
                    }, clipContext);
                }

                if (s.ox > 0) {
                    pushItem({
                        type: "rect",
                        rect: rectData({ x: paddingRect.x, y: paddingRect.y, w: Math.min(s.ox, paddingRect.w), h: paddingRect.h }),
                        fill: s.color,
                        radii: null,
                    }, clipContext);
                } else if (s.ox < 0) {
                    const w = Math.min(-s.ox, paddingRect.w);
                    pushItem({
                        type: "rect",
                        rect: rectData({ x: paddingRect.x + paddingRect.w - w, y: paddingRect.y, w: w, h: paddingRect.h }),
                        fill: s.color,
                        radii: null,
                    }, clipContext);
                }
            } else if (s.blur > 0 && !context.transform) {
                // Blurred inset shadow: stroke outside the inner cutout, clipped to padding box
                const thickness = Math.max(s.blur * 2, Math.abs(s.ox), Math.abs(s.oy)) + Math.max(0, s.spread) + 4;
                const holeRect = {
                    x: paddingRect.x + s.ox + s.spread,
                    y: paddingRect.y + s.oy + s.spread,
                    w: Math.max(0, paddingRect.w - s.spread * 2),
                    h: Math.max(0, paddingRect.h - s.spread * 2),
                };
                const strokeRect = {
                    x: holeRect.x - thickness / 2,
                    y: holeRect.y - thickness / 2,
                    w: holeRect.w + thickness,
                    h: holeRect.h + thickness,
                };

                pushItem({
                    type: "border",
                    rect: rectData(strokeRect),
                    width: round(thickness),
                    color: s.color,
                    dash: "solid",
                    radii: expandRadii(innerRadii, thickness / 2 - s.spread, strokeRect),
                    blur: round(s.blur / 2),
                }, clipContext);
            }
        }
    }

    function paintBackgroundColor(style, rect, radii, aabbRect, context) {
        const color = parseColor(style.backgroundColor);

        if (color && isWorthPainting(aabbRect, context)) {
            pushItem({ type: "rect", rect: rectData(rect), fill: color, radii: radii }, context);
        }
    }

    function paintBorders(style, rect, borders, radii, aabbRect, context) {
        const sides = ["top", "right", "bottom", "left"];
        const styles = {
            top: style.borderTopStyle,
            right: style.borderRightStyle,
            bottom: style.borderBottomStyle,
            left: style.borderLeftStyle,
        };
        const colors = {
            top: style.borderTopColor,
            right: style.borderRightColor,
            bottom: style.borderBottomColor,
            left: style.borderLeftColor,
        };
        const parsedColors = {};

        const visibleSides = sides.filter((side) => {
            if (borders[side] <= 0 || styles[side] === "none" || styles[side] === "hidden") {
                return false;
            }
            parsedColors[side] = parseColor(colors[side]);
            return Boolean(parsedColors[side]);
        });

        if (visibleSides.length === 0 || !isWorthPainting(aabbRect, context)) {
            return;
        }

        const isUniform = visibleSides.length === 4 && sides.every((side) =>
            borders[side] === borders.top && styles[side] === styles.top && colors[side] === colors.top
        );

        if (isUniform) {
            const width = borders.top;
            const inset = width / 2;
            const strokeRect = { x: rect.x + inset, y: rect.y + inset, w: rect.w - width, h: rect.h - width };

            if (strokeRect.w > 0 && strokeRect.h > 0) {
                pushItem({
                    type: "border",
                    rect: rectData(strokeRect),
                    width: round(width),
                    color: parsedColors.top,
                    dash: (styles.top === "dashed" || styles.top === "dotted") ? styles.top : "solid",
                    radii: insetRadii(radii, inset),
                }, context);
            } else {
                // Thick border fills the entire border box
                pushItem({
                    type: "rect",
                    rect: rectData(rect),
                    fill: parsedColors.top,
                    radii: radii,
                }, context);
            }
            return;
        }

        // Non-uniform borders: clip to rounded outer box if border-radius is present
        const borderContext = (radii && !context.transform)
            ? { ...context, clip: addClip(context.clip, rect, radii) }
            : context;

        const bt = borders.top;
        const br = borders.right;
        const bb = borders.bottom;
        const bl = borders.left;
        const x0 = rect.x;
        const y0 = rect.y;
        const x1 = rect.x + rect.w;
        const y1 = rect.y + rect.h;

        // Clamp inner miter coordinates if opposing borders exceed the box dimensions
        const ix0 = Math.min(x0 + bl, x0 + rect.w * (bl / Math.max(bl + br, 1e-6)));
        const ix1 = Math.max(x1 - br, ix0);
        const iy0 = Math.min(y0 + bt, y0 + rect.h * (bt / Math.max(bt + bb, 1e-6)));
        const iy1 = Math.max(y1 - bb, iy0);

        for (const side of visibleSides) {
            const width = borders[side];
            const sideStyle = styles[side];
            const color = parsedColors[side];

            // Dashed or dotted individual side -> emit crisp vector <line>
            if (sideStyle === "dashed" || sideStyle === "dotted") {
                let xStart, yStart, xEnd, yEnd;

                switch (side) {
                    case "top":    xStart = x0; yStart = y0 + width / 2; xEnd = x1; yEnd = yStart; break;
                    case "right":  xStart = x1 - width / 2; yStart = y0; xEnd = xStart; yEnd = y1; break;
                    case "bottom": xStart = x0; yStart = y1 - width / 2; xEnd = x1; yEnd = yStart; break;
                    case "left":   xStart = x0 + width / 2; yStart = y0; xEnd = xStart; yEnd = y1; break;
                }

                pushItem({
                    type: "line",
                    x1: round(xStart),
                    y1: round(yStart),
                    x2: round(xEnd),
                    y2: round(yEnd),
                    width: round(width),
                    color: color,
                    dash: sideStyle,
                }, borderContext);
                continue;
            }

            // Check if adjacent sides have zero width -> simple rectangle; otherwise mitered trapezoid/triangle polygon
            const needsMiter = (side === "top" || side === "bottom") ? (bl > 0 || br > 0) : (bt > 0 || bb > 0);

            if (!needsMiter) {
                let strip;
                switch (side) {
                    case "top":    strip = { x: x0, y: y0, w: rect.w, h: width }; break;
                    case "right":  strip = { x: x1 - width, y: y0, w: width, h: rect.h }; break;
                    case "bottom": strip = { x: x0, y: y1 - width, w: rect.w, h: width }; break;
                    case "left":   strip = { x: x0, y: y0, w: width, h: rect.h }; break;
                }

                pushItem({ type: "rect", rect: rectData(strip), fill: color, radii: null }, borderContext);
            } else {
                let pts;
                switch (side) {
                    case "top":    pts = [x0, y0, x1, y0, ix1, iy0, ix0, iy0]; break;
                    case "right":  pts = [x1, y0, x1, y1, ix1, iy1, ix1, iy0]; break;
                    case "bottom": pts = [x1, y1, x0, y1, ix0, iy1, ix1, iy1]; break;
                    case "left":   pts = [x0, y1, x0, y0, ix0, iy0, ix0, iy1]; break;
                }

                pushItem({
                    type: "polygon",
                    points: pts.map(round),
                    fill: color,
                    closed: true,
                }, borderContext);
            }
        }
    }

    ////////////////////////////////////////////////////////////////////////////
    // Text
    ////////////////////////////////////////////////////////////////////////////

    const metricsCanvas = document.createElement("canvas");
    const metricsContext = metricsCanvas.getContext("2d");
    const fontMetricsCache = new Map();
    let graphemeSegmenter = null;
    try {
        if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
            graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
        }
    } catch (error) {
        graphemeSegmenter = null;
    }

    function getRangeForDocument(doc) {
        let range = rangeByDoc.get(doc);

        if (!range) {
            range = doc.createRange();
            rangeByDoc.set(doc, range);
        }

        return range;
    }

    function getCanvasFont(style) {
        return [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].join(" ");
    }

    // Returns fraction of the text box's height that lies above the baseline
    function getAscentRatio(style) {
        const font = getCanvasFont(style);
        let ratio = fontMetricsCache.get(font);

        if (ratio === undefined) {
            metricsContext.font = font;
            const metrics = metricsContext.measureText("Hg");
            const ascent = metrics.fontBoundingBoxAscent;
            const descent = metrics.fontBoundingBoxDescent;

            ratio = (ascent > 0 && descent >= 0) ? ascent / (ascent + descent) : 0.8;
            fontMetricsCache.set(font, ratio);
        }

        return ratio;
    }

    function measureTextWidth(text, style) {
        metricsContext.font = getCanvasFont(style);

        return metricsContext.measureText(text).width;
    }

    function applyTextTransform(text, style) {
        switch (style.textTransform) {
            case "uppercase":
                return text.toUpperCase();

            case "lowercase":
                return text.toLowerCase();

            case "capitalize":
                return text.replace(/(^|[\s\-])(\S)/g, (match, prefix, letter) => prefix + letter.toUpperCase());

            default:
                return text;
        }
    }

    function expandTabs(text, tabSize) {
        if (!text.includes("\t")) {
            return text;
        }

        const size = Math.max(1, Math.round(tabSize) || 8);
        let col = 0;
        let out = "";

        for (const ch of text) {
            if (ch === "\t") {
                const spaces = size - (col % size);
                out += " ".repeat(spaces);
                col += spaces;
            } else {
                out += ch;
                col++;
            }
        }

        return out;
    }

    function trimCssWhitespace(str) {
        return str.replace(/^[ \t\n\f\r]+|[ \t\n\f\r]+$/g, "");
    }

    function getTextDecoration(style) {
        const line = style.textDecorationLine || style.textDecoration || "";
        const decorations = [];

        for (const decoration of ["underline", "line-through", "overline"]) {
            if (line.includes(decoration)) {
                decorations.push(decoration);
            }
        }

        return decorations.join(" ");
    }

    // Visual-line test based purely on vertical overlap (supports LTR, RTL, bidi, and italic overhangs)
    function isSameVisualLine(a, b) {
        const minH = Math.min(a.height, b.height);

        if (minH <= 0) {
            return Math.abs(a.top - b.top) < 1;
        }

        const overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);

        return overlap > minH * 0.25;
    }

    function getCodePointBoundaries(text) {
        if (graphemeSegmenter) {
            const bounds = [];
            for (const seg of graphemeSegmenter.segment(text)) {
                bounds.push(seg.index);
            }
            bounds.push(text.length);
            return bounds;
        }

        const bounds = [];
        for (let i = 0; i < text.length; ) {
            bounds.push(i);
            i += (text.codePointAt(i) > 0xFFFF) ? 2 : 1;
        }
        bounds.push(text.length);
        return bounds;
    }

    function pushTextLine(text, left, right, top, bottom, style, fill, context) {
        if (text.length === 0) {
            return;
        }

        const aabbRect = {
            x: left + context.offsetX,
            y: top + context.offsetY,
            w: Math.max(0, right - left),
            h: Math.max(0, bottom - top),
        };

        if (!isWorthPainting({ x: aabbRect.x, y: aabbRect.y, w: Math.max(aabbRect.w, 1), h: Math.max(aabbRect.h, 1) }, context)) {
            return;
        }

        const transformedText = applyTextTransform(text, style);
        const fontSize = parseFloat(style.fontSize) || 16;
        const letterSpacing = parseFloat(style.letterSpacing) || 0;
        const linear = context.linear;

        let x = aabbRect.x;
        let y = aabbRect.y + aabbRect.h * getAscentRatio(style);
        let width = aabbRect.w;
        let itemContext = context;

        if (!isIdentityLinear(linear)) {
            const [a, b, c, d] = linear;
            const localW = Math.max(1, measureTextWidth(transformedText, style) + Math.max(0, transformedText.length - 1) * letterSpacing);
            const localH = fontSize * 1.2;
            const cx = aabbRect.x + aabbRect.w / 2;
            const cy = aabbRect.y + aabbRect.h / 2;
            const tx = cx - (a * (localW / 2) + c * (localH / 2));
            const ty = cy - (b * (localW / 2) + d * (localH / 2));

            x = 0;
            y = localH * getAscentRatio(style);
            width = localW;
            itemContext = { ...context, transform: roundMatrix([a, b, c, d, tx, ty]) };
        } else if (context.transform) {
            itemContext = { ...context, transform: null };
        }

        const item = {
            type: "text",
            x: round(x),
            y: round(y),
            width: round(width),
            text: transformedText,
            fontFamily: style.fontFamily,
            fontSize: round(fontSize),
            fontWeight: style.fontWeight,
            fontStyle: style.fontStyle,
            decoration: context.decoration,
            fill: fill,
        };

        if (Math.abs(letterSpacing) >= 0.05) {
            item.letterSpacing = round(letterSpacing);
        }

        pushItem(item, itemContext);
    }

    function getNonEmptyRects(range) {
        const raw = range.getClientRects();
        const result = [];

        for (let i = 0; i < raw.length; i++) {
            const r = raw[i];
            if (r.width > 0 || r.height > 0) {
                result.push(r);
            }
        }

        return result;
    }

    function unionClientRects(rects) {
        let left = rects[0].left;
        let right = rects[0].right;
        let top = rects[0].top;
        let bottom = rects[0].bottom;

        for (let i = 1; i < rects.length; i++) {
            const r = rects[i];
            if (r.left < left) left = r.left;
            if (r.right > right) right = r.right;
            if (r.top < top) top = r.top;
            if (r.bottom > bottom) bottom = r.bottom;
        }

        return { left, right, top, bottom };
    }

    function processTextNode(textNode, style, context) {
        const text = textNode.nodeValue;

        if (!text || style.visibility !== "visible") {
            return;
        }

        const fill = parseColor(style.webkitTextFillColor || style.color);

        if (!fill) {
            return;
        }

        const whiteSpace = style.whiteSpace;
        const collapsesSpaces = (whiteSpace === "normal" || whiteSpace === "nowrap" || whiteSpace === "pre-line");
        const preservesNewlines = (whiteSpace === "pre" || whiteSpace === "pre-wrap" || whiteSpace === "pre-line" || whiteSpace === "break-spaces");
        const tabSize = parseFloat(style.tabSize) || 8;

        if (collapsesSpaces && !CSS_NON_WS_RE.test(text)) {
            return;
        }

        const range = getRangeForDocument(context.doc);
        range.selectNodeContents(textNode);
        const nodeRects = getNonEmptyRects(range);

        if (nodeRects.length === 0) {
            return;
        }

        // Fast path: all client rects lie on a single visual line and there are no preserved newlines
        const isSingleVisualLine = nodeRects.every((r) => isSameVisualLine(r, nodeRects[0]));

        if (isSingleVisualLine && (!preservesNewlines || !text.includes("\n"))) {
            const fullBox = unionClientRects(nodeRects);

            if (fullBox.right > fullBox.left && fullBox.bottom > fullBox.top) {
                if (collapsesSpaces) {
                    const start = text.search(CSS_NON_WS_RE);
                    const trimmed = trimCssWhitespace(text);
                    const end = start + trimmed.length;

                    range.setStart(textNode, start);
                    range.setEnd(textNode, end);
                    const tightRects = getNonEmptyRects(range);
                    const box = (tightRects.length > 0) ? unionClientRects(tightRects) : fullBox;

                    pushTextLine(trimmed.replace(CSS_WS_RUN_RE, " "), box.left, box.right,
                                 fullBox.top, fullBox.bottom, style, fill, context);
                } else {
                    pushTextLine(expandTabs(text, tabSize), fullBox.left, fullBox.right,
                                 fullBox.top, fullBox.bottom, style, fill, context);
                }
            }

            return;
        }

        // Multi-line path: binary-search visual line breaks along grapheme/code-point boundaries
        const boundaries = getCodePointBoundaries(text);
        const numBounds = boundaries.length - 1;
        let bIndex = 0;

        while (bIndex < numBounds) {
            // Skip collapsed whitespace (or leading newline already consumed)
            if (collapsesSpaces) {
                while (bIndex < numBounds && CSS_WS_RE.test(text.slice(boundaries[bIndex], boundaries[bIndex + 1]))) {
                    bIndex++;
                }
                if (bIndex >= numBounds) {
                    break;
                }
            }

            const startPos = boundaries[bIndex];

            if (preservesNewlines && text[startPos] === "\n") {
                bIndex++;
                continue;
            }

            // Find the first boundary on this line that produces a visible rect
            let refRect = null;
            let firstVisibleB = bIndex;

            while (firstVisibleB < numBounds) {
                const cStart = boundaries[firstVisibleB];
                const cEnd = boundaries[firstVisibleB + 1];

                if (preservesNewlines && text[cStart] === "\n") {
                    break;
                }

                range.setStart(textNode, cStart);
                range.setEnd(textNode, cEnd);
                const charRects = getNonEmptyRects(range);

                if (charRects.length > 0) {
                    refRect = charRects[0];
                    break;
                }

                firstVisibleB++;
            }

            if (!refRect) {
                bIndex = firstVisibleB + 1;
                continue;
            }

            // Limit search to before the next hard newline when newlines are preserved
            let maxB = numBounds;

            if (preservesNewlines) {
                const nlPos = text.indexOf("\n", boundaries[firstVisibleB]);
                if (nlPos !== -1) {
                    let lo = firstVisibleB;
                    let hi = numBounds;
                    while (lo < hi) {
                        const mid = (lo + hi) >> 1;
                        if (boundaries[mid] < nlPos) lo = mid + 1;
                        else hi = mid;
                    }
                    maxB = lo;
                }
            }

            // Fast check if the remainder up to maxB fits on this visual line
            let lineEndB = maxB;
            range.setStart(textNode, startPos);
            range.setEnd(textNode, boundaries[maxB]);
            const fullRemRects = getNonEmptyRects(range);

            if (!fullRemRects.every((r) => isSameVisualLine(r, refRect))) {
                let lo = firstVisibleB + 1;
                let hi = maxB;

                while (lo < hi) {
                    const mid = (lo + hi + 1) >> 1;
                    range.setStart(textNode, startPos);
                    range.setEnd(textNode, boundaries[mid]);
                    const midRects = getNonEmptyRects(range);

                    if (midRects.every((r) => isSameVisualLine(r, refRect))) {
                        lo = mid;
                    } else {
                        hi = mid - 1;
                    }
                }

                lineEndB = lo;
            }

            const endPos = boundaries[lineEndB];
            const rawSlice = text.slice(startPos, endPos);

            if (collapsesSpaces) {
                const trimmed = trimCssWhitespace(rawSlice);

                if (trimmed.length > 0) {
                    const leadTrim = rawSlice.search(CSS_NON_WS_RE);
                    const measStart = startPos + leadTrim;
                    const measEnd = measStart + trimmed.length;

                    range.setStart(textNode, measStart);
                    range.setEnd(textNode, measEnd);
                    const lineRects = getNonEmptyRects(range);

                    if (lineRects.length > 0) {
                        const box = unionClientRects(lineRects);
                        pushTextLine(trimmed.replace(CSS_WS_RUN_RE, " "), box.left, box.right,
                                     box.top, box.bottom, style, fill, context);
                    }
                }
            } else if (rawSlice.length > 0) {
                range.setStart(textNode, startPos);
                range.setEnd(textNode, endPos);
                const lineRects = getNonEmptyRects(range);

                if (lineRects.length > 0) {
                    const box = unionClientRects(lineRects);
                    pushTextLine(expandTabs(rawSlice, tabSize), box.left, box.right,
                                 box.top, box.bottom, style, fill, context);
                }
            }

            bIndex = Math.max(bIndex + 1, lineEndB);

            if (preservesNewlines && bIndex < numBounds && text[boundaries[bIndex]] === "\n") {
                bIndex++;
            }
        }
    }

    ////////////////////////////////////////////////////////////////////////////
    // List Markers and Pseudo-Elements
    ////////////////////////////////////////////////////////////////////////////

    function toAlphaCounter(n, upper) {
        if (n <= 0) {
            return String(n);
        }

        let str = "";
        let num = n;

        while (num > 0) {
            num--;
            str = String.fromCharCode((upper ? 65 : 97) + (num % 26)) + str;
            num = Math.floor(num / 26);
        }

        return str;
    }

    function toRomanCounter(n, upper) {
        if (n <= 0 || n >= 4000) {
            return String(n);
        }

        const table = [
            [1000, "m"], [900, "cm"], [500, "d"], [400, "cd"],
            [100, "c"], [90, "xc"], [50, "l"], [40, "xl"],
            [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"],
        ];
        let num = n;
        let out = "";

        for (const [val, sym] of table) {
            while (num >= val) {
                out += sym;
                num -= val;
            }
        }

        return upper ? out.toUpperCase() : out;
    }

    function getListItemOrdinal(element) {
        const parent = element.parentElement;

        if (!parent) {
            return 1;
        }

        const isReversed = parent.localName === "ol" && parent.reversed;
        const listItems = [];

        for (const child of parent.children) {
            if (child.localName === "li") {
                listItems.push(child);
            }
        }

        let counter = (parent.localName === "ol")
            ? (parent.hasAttribute("start") ? parent.start : (isReversed ? listItems.length : 1))
            : 1;

        for (const item of listItems) {
            if (item.hasAttribute("value")) {
                const parsed = parseInt(item.getAttribute("value"), 10);
                if (!Number.isNaN(parsed)) {
                    counter = parsed;
                }
            }

            if (item === element) {
                return counter;
            }

            counter += isReversed ? -1 : 1;
        }

        return 1;
    }

    function formatListMarker(listStyleType, ordinal) {
        switch (listStyleType) {
            case "disc":                 return "•";
            case "circle":               return "◦";
            case "square":               return "▪";
            case "decimal":              return ordinal + ".";
            case "decimal-leading-zero": return (ordinal >= 0 && ordinal < 10 ? "0" : "") + ordinal + ".";
            case "lower-alpha":
            case "lower-latin":          return toAlphaCounter(ordinal, false) + ".";
            case "upper-alpha":
            case "upper-latin":          return toAlphaCounter(ordinal, true) + ".";
            case "lower-roman":          return toRomanCounter(ordinal, false) + ".";
            case "upper-roman":          return toRomanCounter(ordinal, true) + ".";
            default:                     return null;
        }
    }

    function paintListMarker(element, style, rect, borders, paddings, aabbRect, context) {
        if (style.display !== "list-item" || style.listStyleType === "none" || style.listStyleImage !== "none") {
            return;
        }

        const markerText = formatListMarker(style.listStyleType, getListItemOrdinal(element));

        if (!markerText) {
            return;
        }

        const markerStyle = context.win.getComputedStyle(element, "::marker");
        const fill = parseColor(markerStyle.color || style.webkitTextFillColor || style.color);

        if (!fill) {
            return;
        }

        const fontSize = parseFloat(markerStyle.fontSize) || parseFloat(style.fontSize) || 16;
        const lineHeight = parseFloat(style.lineHeight) || fontSize * 1.2;
        const markerWidth = measureTextWidth(markerText, markerStyle);
        const gap = fontSize * 0.45;
        const isRtl = style.direction === "rtl";
        const isInside = style.listStylePosition === "inside";

        let x;
        if (isInside) {
            x = isRtl ? (rect.x + rect.w - borders.right - paddings.right - markerWidth) : (rect.x + borders.left + paddings.left);
        } else {
            x = isRtl ? (rect.x + rect.w + gap) : (rect.x - gap - markerWidth);
        }

        const textTop = rect.y + borders.top + paddings.top + (lineHeight - fontSize * 1.2) / 2;
        const markerAabb = {
            x: isRtl ? aabbRect.x : aabbRect.x - gap - markerWidth,
            y: aabbRect.y,
            w: aabbRect.w + gap + markerWidth,
            h: Math.max(aabbRect.h, lineHeight),
        };

        if (!isWorthPainting(markerAabb, context)) {
            return;
        }

        pushItem({
            type: "text",
            x: round(x),
            y: round(textTop + fontSize * 1.2 * getAscentRatio(markerStyle)),
            width: round(markerWidth),
            text: markerText,
            fontFamily: markerStyle.fontFamily || style.fontFamily,
            fontSize: round(fontSize),
            fontWeight: markerStyle.fontWeight || style.fontWeight,
            fontStyle: markerStyle.fontStyle || style.fontStyle,
            decoration: "",
            fill: fill,
        }, context);
    }

    function parseCssContentString(contentValue) {
        if (!contentValue || contentValue === "none" || contentValue === "normal") {
            return null;
        }

        // Extract concatenated quoted string literals (ignoring attr(), counter(), url() for text)
        let result = "";
        let foundQuote = false;
        let i = 0;

        while (i < contentValue.length) {
            const ch = contentValue[i];

            if (ch === "\"" || ch === "'") {
                foundQuote = true;
                const quote = ch;
                i++;

                while (i < contentValue.length && contentValue[i] !== quote) {
                    if (contentValue[i] === "\\" && i + 1 < contentValue.length) {
                        i++;
                        const hexMatch = /^([0-9a-fA-F]{1,6})\s?/.exec(contentValue.slice(i));
                        if (hexMatch) {
                            const codePoint = parseInt(hexMatch[1], 16);
                            if (codePoint > 0 && codePoint <= 0x10FFFF) {
                                result += String.fromCodePoint(codePoint);
                            }
                            i += hexMatch[0].length;
                        } else {
                            result += contentValue[i++];
                        }
                    } else {
                        result += contentValue[i++];
                    }
                }

                i++; // skip closing quote
            } else {
                i++;
            }
        }

        return foundQuote ? result : null;
    }

    function paintPseudoElement(element, pseudo, parentStyle, parentRect, parentBorders, parentPaddings, parentAabb, context, sc) {
        const pseudoStyle = context.win.getComputedStyle(element, pseudo);

        if (!pseudoStyle || pseudoStyle.content === "none" || pseudoStyle.content === "normal" ||
            pseudoStyle.display === "none" || pseudoStyle.visibility !== "visible") {
            return;
        }

        const rawOpacity = parseFloat(pseudoStyle.opacity);
        const opacity = context.opacity * (Number.isNaN(rawOpacity) ? 1 : rawOpacity);

        if (opacity <= 0) {
            return;
        }

        const textContent = parseCssContentString(pseudoStyle.content);
        const bgColor = parseColor(pseudoStyle.backgroundColor);
        const hasBgImage = pseudoStyle.backgroundImage && pseudoStyle.backgroundImage !== "none";
        const borders = getBorderWidths(pseudoStyle);
        const hasBorders = borders.top > 0 || borders.right > 0 || borders.bottom > 0 || borders.left > 0;
        const shadows = parseBoxShadows(pseudoStyle.boxShadow);

        if (!textContent && !bgColor && !hasBgImage && !hasBorders && shadows.length === 0) {
            return;
        }

        const fontSize = parseFloat(pseudoStyle.fontSize) || 16;
        const lineHeight = parseFloat(pseudoStyle.lineHeight) || fontSize * 1.2;
        const paddings = getPaddings(pseudoStyle);
        const isAbs = pseudoStyle.position === "absolute" || pseudoStyle.position === "fixed";

        let w = parseFloat(pseudoStyle.width);
        let h = parseFloat(pseudoStyle.height);

        if (!(w >= 0)) {
            w = textContent ? measureTextWidth(textContent, pseudoStyle) + paddings.left + paddings.right + borders.left + borders.right : 0;
        } else if (pseudoStyle.boxSizing !== "border-box") {
            w += paddings.left + paddings.right + borders.left + borders.right;
        }

        if (!(h >= 0)) {
            h = textContent ? lineHeight + paddings.top + paddings.bottom + borders.top + borders.bottom : 0;
        } else if (pseudoStyle.boxSizing !== "border-box") {
            h += paddings.top + paddings.bottom + borders.top + borders.bottom;
        }

        let box;
        if (isAbs) {
            const cb = shrinkRect(parentRect, parentBorders);
            const leftVal = parseFloat(pseudoStyle.left);
            const rightVal = parseFloat(pseudoStyle.right);
            const topVal = parseFloat(pseudoStyle.top);
            const bottomVal = parseFloat(pseudoStyle.bottom);

            let x = cb.x;
            if (!Number.isNaN(leftVal)) {
                x = cb.x + leftVal;
            } else if (!Number.isNaN(rightVal)) {
                x = cb.x + cb.w - rightVal - w;
            }

            let y = cb.y;
            if (!Number.isNaN(topVal)) {
                y = cb.y + topVal;
            } else if (!Number.isNaN(bottomVal)) {
                y = cb.y + cb.h - bottomVal - h;
            }

            box = { x: x, y: y, w: w, h: h };
        } else {
            const contentBox = shrinkRect(shrinkRect(parentRect, parentBorders), parentPaddings);
            let x = (pseudo === "::before") ? contentBox.x : Math.max(contentBox.x, contentBox.x + contentBox.w - w);
            let y = contentBox.y + Math.max(0, (contentBox.h - h) / 2);

            if (!context.transform && pseudoStyle.display === "inline" &&
                element !== context.doc.documentElement && element !== context.doc.body &&
                element.childNodes.length > 0 && element.childNodes.length <= 32) {
                const range = getRangeForDocument(context.doc);
                range.selectNodeContents(element);
                const childRects = getNonEmptyRects(range);

                if (childRects.length > 0) {
                    if (pseudo === "::before") {
                        const first = childRects[0];
                        x = Math.max(contentBox.x, first.left + context.offsetX - w);
                        y = first.top + context.offsetY + (first.height - h) / 2;
                    } else {
                        const last = childRects[childRects.length - 1];
                        x = last.right + context.offsetX;
                        y = last.top + context.offsetY + (last.height - h) / 2;
                    }
                }
            }

            box = { x: x, y: y, w: w, h: h };
        }

        const checkAabb = context.transform ? parentAabb : box;

        if (box.w <= 0 || box.h <= 0 || !isWorthPainting(checkAabb, context)) {
            return;
        }

        // Respect z-index on positioned pseudo-elements (e.g. z-index: -1 decorative backdrops)
        let target = context.target;
        const pseudoZ = parseZIndex(pseudoStyle.zIndex);

        if (isAbs && pseudoZ !== null && sc) {
            const pseudoSC = createStackingContext();
            target = pseudoSC.self;
            if (pseudoZ < 0) {
                sc.negZ.push({ z: pseudoZ, sc: pseudoSC });
            } else if (pseudoZ > 0) {
                sc.posZ.push({ z: pseudoZ, sc: pseudoSC });
            } else {
                sc.positioned.push(pseudoSC);
            }
        }

        const pseudoContext = { ...context, opacity: opacity, target: target };
        const radii = getRadii(pseudoStyle, box);

        if (shadows.length > 0) {
            paintOuterBoxShadows(shadows, box, radii, checkAabb, pseudoContext);
        }

        if (bgColor) {
            pushItem({ type: "rect", rect: rectData(box), fill: bgColor, radii: radii }, pseudoContext);
        }

        if (hasBgImage) {
            paintBackgroundImages(pseudoStyle, box, borders, paddings, radii, checkAabb, pseudoContext);
        }

        if (shadows.length > 0) {
            paintInsetBoxShadows(shadows, box, borders, radii, checkAabb, pseudoContext);
        }

        if (hasBorders) {
            paintBorders(pseudoStyle, box, borders, radii, checkAabb, pseudoContext);
        }

        if (textContent && CSS_NON_WS_RE.test(textContent)) {
            const fill = parseColor(pseudoStyle.webkitTextFillColor || pseudoStyle.color);

            if (fill) {
                const transformed = applyTextTransform(textContent, pseudoStyle);
                const textW = measureTextWidth(transformed, pseudoStyle);
                const innerBox = shrinkRect(shrinkRect(box, borders), paddings);
                const textTop = innerBox.y + (innerBox.h - fontSize * 1.2) / 2;

                pushItem({
                    type: "text",
                    x: round(innerBox.x),
                    y: round(textTop + fontSize * 1.2 * getAscentRatio(pseudoStyle)),
                    width: round(textW),
                    text: transformed,
                    fontFamily: pseudoStyle.fontFamily,
                    fontSize: round(fontSize),
                    fontWeight: pseudoStyle.fontWeight,
                    fontStyle: pseudoStyle.fontStyle,
                    decoration: getTextDecoration(pseudoStyle),
                    fill: fill,
                }, pseudoContext);
            }
        }
    }

    ////////////////////////////////////////////////////////////////////////////
    // Form Controls
    ////////////////////////////////////////////////////////////////////////////

    function wrapFormLine(text, maxWidth, style) {
        if (maxWidth <= 0 || text.length === 0 || measureTextWidth(text, style) <= maxWidth) {
            return [text];
        }

        const result = [];
        const words = text.split(/(\s+)/);
        let current = "";

        for (const word of words) {
            if (current && measureTextWidth(current + word, style) > maxWidth) {
                result.push(current.trimEnd());
                current = word.trimStart();
            } else {
                current += word;
            }
        }

        if (current || result.length === 0) {
            result.push(current);
        }

        return result;
    }

    // Text and state indicators inside form controls don't exist as text nodes, so they are painted separately
    function paintFormControl(element, style, rect, borders, paddings, aabbRect, context) {
        const tagName = element.localName;
        const type = (tagName === "input") ? (element.type || "text").toLowerCase() : "";

        // Checkboxes and radio buttons
        if (tagName === "input" && (type === "checkbox" || type === "radio")) {
            if (!isWorthPainting(aabbRect, context)) {
                return;
            }

            const accentColor = parseColor(style.accentColor) || [0, 117, 255, 1];
            const borderColor = parseColor(style.borderTopColor) || [118, 118, 118, 1];
            const isRadio = type === "radio";
            const radius = isRadio ? round(Math.min(rect.w, rect.h) / 2) : round(Math.min(3, rect.w * 0.2));
            const boxRadii = [radius, radius, radius, radius];

            if (element.checked) {
                pushItem({ type: "rect", rect: rectData(rect), fill: accentColor, radii: boxRadii }, context);

                if (isRadio) {
                    const dotSize = Math.max(2, Math.min(rect.w, rect.h) * 0.42);
                    const dotRect = {
                        x: rect.x + (rect.w - dotSize) / 2,
                        y: rect.y + (rect.h - dotSize) / 2,
                        w: dotSize,
                        h: dotSize,
                    };
                    const dotR = round(dotSize / 2);
                    pushItem({ type: "rect", rect: rectData(dotRect), fill: [255, 255, 255, 1], radii: [dotR, dotR, dotR, dotR] }, context);
                } else {
                    const x = rect.x;
                    const y = rect.y;
                    const w = rect.w;
                    const h = rect.h;
                    pushItem({
                        type: "polygon",
                        points: [
                            round(x + w * 0.22), round(y + h * 0.52),
                            round(x + w * 0.42), round(y + h * 0.72),
                            round(x + w * 0.78), round(y + h * 0.28),
                        ],
                        stroke: [255, 255, 255, 1],
                        strokeWidth: round(Math.max(1.5, Math.min(w, h) * 0.14)),
                        closed: false,
                        lineCap: "round",
                        lineJoin: "round",
                    }, context);
                }
            } else {
                const bg = parseColor(style.backgroundColor) || [255, 255, 255, 1];
                pushItem({ type: "rect", rect: rectData(rect), fill: bg, radii: boxRadii }, context);
                const strokeRect = { x: rect.x + 0.5, y: rect.y + 0.5, w: Math.max(0, rect.w - 1), h: Math.max(0, rect.h - 1) };
                if (strokeRect.w > 0 && strokeRect.h > 0) {
                    pushItem({
                        type: "border",
                        rect: rectData(strokeRect),
                        width: 1,
                        color: borderColor,
                        dash: "solid",
                        radii: insetRadii(boxRadii, 0.5),
                    }, context);
                }
            }
            return;
        }

        let lines = null;
        let fill = parseColor(style.webkitTextFillColor || style.color);
        let defaultAlign = "left";

        if (tagName === "input") {
            if (type === "button" || type === "submit" || type === "reset") {
                const fallback = (type === "submit") ? "Submit" : (type === "reset") ? "Reset" : "";
                lines = [element.value || fallback];
                defaultAlign = "center";
            } else if (["text", "search", "email", "url", "tel", "number", "password", "date", "time", "month", "week"].includes(type)) {
                if (element.value) {
                    lines = [(type === "password") ? "•".repeat(element.value.length) : element.value];
                } else if (element.placeholder) {
                    lines = [element.placeholder];
                    fill = parseColor(context.win.getComputedStyle(element, "::placeholder").color) || fill;
                }
            }
        } else if (tagName === "textarea") {
            if (element.value) {
                lines = element.value.split("\n");
            } else if (element.placeholder) {
                lines = element.placeholder.split("\n");
                fill = parseColor(context.win.getComputedStyle(element, "::placeholder").color) || fill;
            }
        } else if (tagName === "select") {
            const option = element.options[element.selectedIndex];

            if (option) {
                lines = [option.text];
            }
        }

        const contentRect = shrinkRect(shrinkRect(rect, borders), paddings);

        if (contentRect.w <= 0 || contentRect.h <= 0 || !isWorthPainting(aabbRect, context)) {
            return;
        }

        if (lines && fill) {
            const clippedContext = (context.transform)
                ? { ...context, decoration: "" }
                : { ...context, clip: addClip(context.clip, contentRect), decoration: "" };
            const fontSize = parseFloat(style.fontSize) || 16;
            const lineHeight = parseFloat(style.lineHeight) || fontSize * 1.2;
            const ascentRatio = getAscentRatio(style);
            const scrollLeft = element.scrollLeft || 0;
            const scrollTop = element.scrollTop || 0;
            const textAlign = style.textAlign || defaultAlign;

            // Wrap long lines in <textarea>
            let paintedLines = lines;
            if (tagName === "textarea") {
                paintedLines = [];
                for (const line of lines) {
                    const wrapped = wrapFormLine(line, contentRect.w, style);
                    for (const part of wrapped) {
                        paintedLines.push(part);
                    }
                }
            }

            // Single-line controls center their text vertically, multi-line ones start at the top
            const firstLineTop = (tagName === "textarea")
                ? (contentRect.y - scrollTop)
                : (contentRect.y + (contentRect.h - lineHeight) / 2);

            paintedLines.forEach((rawLine, index) => {
                if (rawLine.length === 0) {
                    return;
                }

                const lineText = applyTextTransform(rawLine, style);
                const width = measureTextWidth(lineText, style);
                let left = contentRect.x - scrollLeft;

                if (textAlign === "center" || (defaultAlign === "center" && textAlign === "start")) {
                    left = contentRect.x + (contentRect.w - width) / 2;
                } else if (textAlign === "right" || (textAlign === "end" && style.direction !== "rtl")) {
                    left = contentRect.x + contentRect.w - width;
                }

                const textTop = firstLineTop + index * lineHeight + (lineHeight - fontSize * 1.2) / 2;

                pushItem({
                    type: "text",
                    x: round(left),
                    y: round(textTop + fontSize * 1.2 * ascentRatio),
                    width: round(width),
                    text: lineText,
                    fontFamily: style.fontFamily,
                    fontSize: round(fontSize),
                    fontWeight: style.fontWeight,
                    fontStyle: style.fontStyle,
                    decoration: "",
                    fill: fill,
                }, clippedContext);
            });
        }

        // Draw subtle dropdown chevron for <select>
        if (tagName === "select" && fill && rect.w >= 24 && rect.h >= 12) {
            const cx = rect.x + rect.w - borders.right - Math.max(8, Math.min(12, rect.h * 0.4));
            const cy = rect.y + rect.h / 2;
            const size = Math.min(4, rect.h * 0.16);

            pushItem({
                type: "polygon",
                points: [
                    round(cx - size), round(cy - size * 0.5),
                    round(cx), round(cy + size * 0.6),
                    round(cx + size), round(cy - size * 0.5),
                ],
                stroke: fill,
                strokeWidth: 1.4,
                closed: false,
                lineCap: "round",
                lineJoin: "round",
            }, context);
        }
    }

    ////////////////////////////////////////////////////////////////////////////
    // Images and Inline SVG
    ////////////////////////////////////////////////////////////////////////////

    // Computes exact destination rectangle for CSS object-fit + object-position
    function computeObjectFitRect(style, contentRect, naturalW, naturalH, defaultFit = "fill") {
        const fit = style.objectFit || defaultFit;
        const posTokens = splitCssTokens(style.objectPosition || "50% 50%");
        const posXToken = posTokens[0] || "50%";
        const posYToken = posTokens[1] || "50%";

        if (fit === "fill" || !(naturalW > 0 && naturalH > 0)) {
            return { drawRect: contentRect, needsClip: false };
        }

        let drawW = contentRect.w;
        let drawH = contentRect.h;

        if (fit === "contain") {
            const scale = Math.min(contentRect.w / naturalW, contentRect.h / naturalH);
            drawW = naturalW * scale;
            drawH = naturalH * scale;
        } else if (fit === "cover") {
            const scale = Math.max(contentRect.w / naturalW, contentRect.h / naturalH);
            drawW = naturalW * scale;
            drawH = naturalH * scale;
        } else if (fit === "none") {
            drawW = naturalW;
            drawH = naturalH;
        } else if (fit === "scale-down") {
            const scale = Math.min(1, contentRect.w / naturalW, contentRect.h / naturalH);
            drawW = naturalW * scale;
            drawH = naturalH * scale;
        }

        const dx = resolveLength(posXToken, contentRect.w - drawW);
        const dy = resolveLength(posYToken, contentRect.h - drawH);
        const drawRect = { x: contentRect.x + dx, y: contentRect.y + dy, w: drawW, h: drawH };
        const needsClip = drawRect.x < contentRect.x - 0.5 || drawRect.y < contentRect.y - 0.5 ||
                          drawRect.x + drawRect.w > contentRect.x + contentRect.w + 0.5 ||
                          drawRect.y + drawRect.h > contentRect.y + contentRect.h + 0.5;

        return { drawRect, needsClip };
    }

    // Draws something drawable onto a canvas and returns it as a data URL (or null if that's not allowed)
    function rasterize(source, sourceWidth, sourceHeight, displayWidth, displayHeight, preferJpeg) {
        if (!(sourceWidth > 0 && sourceHeight > 0)) {
            return null;
        }

        const maxSize = MAX_IMAGE_SCALE * Math.max(devicePixelRatio, 1) * Math.max(displayWidth, displayHeight, 1);
        let scale = Math.min(1, maxSize / Math.max(sourceWidth, sourceHeight, 1));
        let width = Math.max(1, Math.round(sourceWidth * scale));
        let height = Math.max(1, Math.round(sourceHeight * scale));

        if (width * height > MAX_CANVAS_AREA) {
            const areaScale = Math.sqrt(MAX_CANVAS_AREA / (width * height));
            width = Math.max(1, Math.round(width * areaScale));
            height = Math.max(1, Math.round(height * areaScale));
        }

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;

        try {
            canvas.getContext("2d").drawImage(source, 0, 0, width, height);

            // Throws if the canvas got "tainted" by an image from a different origin
            return (preferJpeg) ? canvas.toDataURL("image/jpeg", 0.92) : canvas.toDataURL("image/png");
        } catch (error) {
            return null;
        }
    }

    function loadImage(url) {
        if (!url) {
            return Promise.resolve(null);
        }

        const isBlob = url.startsWith("blob:");

        if (!isBlob) {
            const cached = imageLoadCache.get(url);
            if (cached) {
                return cached;
            }
        }

        // Event handlers and timers don't run when JavaScript is disabled for the page, promises do
        const image = new Image();

        if (!isBlob && !url.startsWith("data:")) {
            image.crossOrigin = "anonymous";
        }

        image.src = url;
        const decodePromise = image.decode().then(() => image, () => null);
        const promise = new Promise((resolve) => {
            let settled = false;
            let timerId = null;

            const done = (val) => {
                if (!settled) {
                    settled = true;
                    if (timerId !== null && typeof clearTimeout === "function") {
                        clearTimeout(timerId);
                    }
                    resolve(val);
                }
            };

            if (!isBlob && !url.startsWith("data:") && typeof setTimeout === "function") {
                timerId = setTimeout(() => done(null), IMAGE_LOAD_TIMEOUT_MS);
            }

            decodePromise.then(done, () => done(null));
        });

        if (!isBlob) {
            imageLoadCache.set(url, promise);
        }

        return promise;
    }

    function pushImageItem(imageIndex, rect, contentRect, radii, needsClip, context) {
        if (imageIndex < 0) {
            skippedImageCount++;
            return null;
        }

        let itemContext = context;
        let itemRadii = radii;

        if (needsClip && !context.transform) {
            itemContext = { ...context, clip: addClip(context.clip, contentRect, radii) };
            itemRadii = null;
        }

        return pushItem({
            type: "image",
            rect: rectData(rect),
            image: imageIndex,
            preserveAspectRatio: "none",
            radii: itemRadii,
        }, itemContext);
    }

    function paintImage(element, style, rect, borders, paddings, radii, aabbRect, context) {
        const contentRect = shrinkRect(shrinkRect(rect, borders), paddings);

        if (contentRect.w <= 0 || contentRect.h <= 0 || !isWorthPainting(aabbRect, context)) {
            return;
        }

        const innerEdges = {
            top: borders.top + paddings.top,
            right: borders.right + paddings.right,
            bottom: borders.bottom + paddings.bottom,
            left: borders.left + paddings.left,
        };
        const contentRadii = insetRadiiByEdges(radii, innerEdges, contentRect);

        if (element.localName === "img") {
            if (!element.complete || element.naturalWidth === 0) {
                skippedImageCount++;
                return;
            }

            const source = element.currentSrc || element.src || "";
            const preferJpeg = /^data:image\/jpe?g|\.jpe?g($|[?#])/i.test(source);
            const fitted = computeObjectFitRect(style, contentRect, element.naturalWidth, element.naturalHeight, "fill");
            const cacheKey = source ? `${source}|${Math.round(contentRect.w)}x${Math.round(contentRect.h)}|${preferJpeg ? 1 : 0}` : null;
            let cached = cacheKey ? imgRasterCache.get(cacheKey) : undefined;

            if (typeof cached === "number") {
                pushImageItem(cached, fitted.drawRect, contentRect, contentRadii, fitted.needsClip, context);
                return;
            }

            if (cached && typeof cached.then === "function") {
                let itemContext = context;
                let itemRadii = contentRadii;
                if (fitted.needsClip && !context.transform) {
                    itemContext = { ...context, clip: addClip(context.clip, contentRect, contentRadii) };
                    itemRadii = null;
                }
                const placeholder = pushItem({
                    type: "image",
                    rect: rectData(fitted.drawRect),
                    image: -1,
                    preserveAspectRatio: "none",
                    radii: itemRadii,
                }, itemContext);

                pendingTasks.push(cached.then((idx) => {
                    if (idx >= 0) {
                        placeholder.image = idx;
                    }
                }));
                return;
            }

            const dataUrl = rasterize(element, element.naturalWidth, element.naturalHeight, contentRect.w, contentRect.h, preferJpeg);

            if (dataUrl) {
                const imageIndex = registerImage(dataUrl);
                if (cacheKey) {
                    imgRasterCache.set(cacheKey, imageIndex);
                }
                pushImageItem(imageIndex, fitted.drawRect, contentRect, contentRadii, fitted.needsClip, context);
            } else if (source && /^https?:\/\//i.test(source)) {
                // Canvas was tainted because the <img> lacked crossorigin="anonymous"; retry once via CORS fetch
                let itemContext = context;
                let itemRadii = contentRadii;
                if (fitted.needsClip && !context.transform) {
                    itemContext = { ...context, clip: addClip(context.clip, contentRect, contentRadii) };
                    itemRadii = null;
                }
                const placeholder = pushItem({
                    type: "image",
                    rect: rectData(fitted.drawRect),
                    image: -1,
                    preserveAspectRatio: "none",
                    radii: itemRadii,
                }, itemContext);

                const retryTask = loadImage(source).then((corsImg) => {
                    if (!corsImg) {
                        return -1;
                    }
                    const retryUrl = rasterize(corsImg, corsImg.naturalWidth, corsImg.naturalHeight, contentRect.w, contentRect.h, preferJpeg);
                    const idx = registerImage(retryUrl);
                    if (cacheKey) {
                        imgRasterCache.set(cacheKey, idx);
                    }
                    return idx;
                });

                if (cacheKey) {
                    imgRasterCache.set(cacheKey, retryTask);
                }

                pendingTasks.push(retryTask.then((idx) => {
                    if (idx >= 0) {
                        placeholder.image = idx;
                    }
                }));
            } else {
                skippedImageCount++;
            }
        } else if (element.localName === "canvas") {
            const fitted = computeObjectFitRect(style, contentRect, element.width, element.height, "fill");
            const dataUrl = rasterize(element, element.width, element.height, contentRect.w, contentRect.h, false);
            pushImageItem(registerImage(dataUrl), fitted.drawRect, contentRect, contentRadii, fitted.needsClip, context);
        } else if (element.localName === "video") {
            if (element.readyState >= 2 && element.videoWidth > 0) {
                const fitted = computeObjectFitRect(style, contentRect, element.videoWidth, element.videoHeight, "contain");
                const dataUrl = rasterize(element, element.videoWidth, element.videoHeight, contentRect.w, contentRect.h, true);
                pushImageItem(registerImage(dataUrl), fitted.drawRect, contentRect, contentRadii, fitted.needsClip, context);
            }
        }
    }

    // Inline SVG gets rasterized (embedding page-provided SVG markup as-is would defeat the purpose of the
    // resulting file being harmless). Page styles don't apply to a standalone copy, so computed ones get inlined.
    const SVG_STYLE_PROPERTIES = [
        "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-opacity", "stroke-linecap",
        "stroke-linejoin", "stroke-dasharray", "stroke-dashoffset", "stroke-miterlimit", "paint-order",
        "vector-effect", "opacity", "color", "visibility", "display", "transform", "transform-origin",
        "font-family", "font-size", "font-weight", "font-style", "text-anchor", "dominant-baseline",
        "stop-color", "stop-opacity",
    ];

    function findElementByIdInScope(rootNode, id, doc) {
        if (rootNode && typeof rootNode.getElementById === "function") {
            const found = rootNode.getElementById(id);
            if (found) {
                return found;
            }
        }

        return doc.getElementById(id);
    }

    function inlineComputedSvgStyles(originalRoot, cloneRoot, win) {
        const originals = [originalRoot, ...originalRoot.querySelectorAll("*")];
        const copies = [cloneRoot, ...cloneRoot.querySelectorAll("*")];
        const count = Math.min(originals.length, copies.length);

        for (let i = 0; i < count; i++) {
            const computed = win.getComputedStyle(originals[i]);
            const existingStyle = copies[i].getAttribute("style") || "";
            const inlined = SVG_STYLE_PROPERTIES
                .map((property) => property + ":" + computed.getPropertyValue(property))
                .join(";");

            copies[i].setAttribute("style", existingStyle ? (inlined + ";" + existingStyle) : inlined);
        }
    }

    function paintInlineSvg(svgElement, style, rect, borders, paddings, radii, aabbRect, context) {
        const contentRect = shrinkRect(shrinkRect(rect, borders), paddings);

        if (contentRect.w <= 0 || contentRect.h <= 0 || !isWorthPainting(aabbRect, context)) {
            return;
        }

        const innerEdges = {
            top: borders.top + paddings.top,
            right: borders.right + paddings.right,
            bottom: borders.bottom + paddings.bottom,
            left: borders.left + paddings.left,
        };
        const contentRadii = insetRadiiByEdges(radii, innerEdges, contentRect);
        const clone = svgElement.cloneNode(true);
        const rootNode = (typeof svgElement.getRootNode === "function") ? svgElement.getRootNode() : context.doc;

        // First inline styles for all original nodes
        inlineComputedSvgStyles(svgElement, clone, context.win);

        // Collect existing IDs inside clone
        const existingIds = new Set();
        clone.querySelectorAll("[id]").forEach((node) => existingIds.add(node.id));
        const extraDefs = [];
        const copiedSpriteSvgs = new Set();

        // Resolve <use> references to symbols/elements defined elsewhere in the document (icon sprites)
        for (const use of clone.querySelectorAll("use")) {
            const reference = use.getAttribute("href") || use.getAttributeNS(XLINK_NS, "href") || "";

            if (!reference.startsWith("#")) {
                continue;
            }

            const id = reference.slice(1);

            if (existingIds.has(id)) {
                continue;
            }

            const target = findElementByIdInScope(rootNode, id, context.doc);

            if (target) {
                const replacement = context.doc.createElementNS(SVG_NS, "svg");

                for (const attribute of ["x", "y", "width", "height", "style", "transform", "fill", "stroke", "opacity", "preserveAspectRatio"]) {
                    if (use.hasAttribute(attribute)) {
                        replacement.setAttribute(attribute, use.getAttribute(attribute));
                    }
                }

                // Keep <symbol> children's own attributes so currentColor/fill/stroke inherit from <use>'s computed style
                if (target.localName === "symbol") {
                    if (target.hasAttribute("viewBox")) {
                        replacement.setAttribute("viewBox", target.getAttribute("viewBox"));
                    }

                    for (const child of target.childNodes) {
                        replacement.appendChild(child.cloneNode(true));
                    }
                } else {
                    replacement.appendChild(target.cloneNode(true));
                }

                // Copy any external <defs> (gradients, clipPaths) from the sprite <svg> once
                const ownerSvg = target.ownerSVGElement;
                if (ownerSvg && ownerSvg !== svgElement && !copiedSpriteSvgs.has(ownerSvg)) {
                    copiedSpriteSvgs.add(ownerSvg);
                    ownerSvg.querySelectorAll("defs").forEach((defs) => extraDefs.push(defs.cloneNode(true)));
                }

                use.replaceWith(replacement);
            }
        }

        if (extraDefs.length > 0) {
            for (const defs of extraDefs) {
                clone.insertBefore(defs, clone.firstChild);
            }
        }

        // Scripts and event handlers wouldn't run in an image anyway, and foreignObject can taint the canvas
        clone.querySelectorAll("script, foreignObject").forEach((node) => node.remove());

        // Synthesize a viewBox if the SVG had explicit pixel dimensions without a viewBox before resizing
        if (!clone.hasAttribute("viewBox")) {
            const origW = parseFloat(svgElement.getAttribute("width"));
            const origH = parseFloat(svgElement.getAttribute("height"));

            if (origW > 0 && origH > 0 && (Math.abs(origW - contentRect.w) > 0.5 || Math.abs(origH - contentRect.h) > 0.5)) {
                clone.setAttribute("viewBox", `0 0 ${origW} ${origH}`);
            }
        }

        clone.setAttribute("xmlns", SVG_NS);
        clone.setAttribute("width", contentRect.w);
        clone.setAttribute("height", contentRect.h);

        const markup = new XMLSerializer().serializeToString(clone);
        const scale = MAX_IMAGE_SCALE * Math.max(devicePixelRatio, 1);
        const cacheKey = `${Math.round(contentRect.w * scale)}x${Math.round(contentRect.h * scale)}|${markup}`;

        const placeholder = pushItem({
            type: "image",
            rect: rectData(contentRect),
            image: -1,
            preserveAspectRatio: "none",
            radii: contentRadii,
        }, context);

        let task = svgRasterCache.get(cacheKey);

        if (!task) {
            const url = URL.createObjectURL(new Blob([markup], { type: "image/svg+xml" }));
            task = loadImage(url).then((image) => {
                URL.revokeObjectURL(url);
                if (!image) {
                    return -1;
                }
                const dataUrl = rasterize(image, contentRect.w * scale, contentRect.h * scale, contentRect.w, contentRect.h, false);
                return registerImage(dataUrl);
            }, () => {
                URL.revokeObjectURL(url);
                return -1;
            });
            svgRasterCache.set(cacheKey, task);
        }

        pendingTasks.push(task.then((imageIndex) => {
            if (imageIndex >= 0) {
                placeholder.image = imageIndex;
            }
        }));
    }

    ////////////////////////////////////////////////////////////////////////////
    // Background Images and Gradients
    ////////////////////////////////////////////////////////////////////////////

    function computeBackgroundLayerSize(sizeValue, naturalWidth, naturalHeight, area) {
        const nw = naturalWidth || area.w;
        const nh = naturalHeight || area.h;

        if (sizeValue === "cover" || sizeValue === "contain") {
            const scales = [area.w / nw, area.h / nh];
            const scale = (sizeValue === "cover") ? Math.max(...scales) : Math.min(...scales);

            return { w: nw * scale, h: nh * scale };
        }

        const tokens = String(sizeValue).trim().split(/\s+/);
        const widthToken = tokens[0] || "auto";
        const heightToken = tokens[1] || "auto";
        let width = (widthToken === "auto") ? null : resolveLength(widthToken, area.w);
        let height = (heightToken === "auto") ? null : resolveLength(heightToken, area.h);

        if (width === null && height === null) {
            width = nw;
            height = nh;
        } else if (width === null) {
            width = height * nw / nh;
        } else if (height === null) {
            height = width * nh / nw;
        }

        return { w: width, h: height };
    }

    // Paints CSS background layers (both vector gradients and raster url() images) in bottom-to-top order
    function paintBackgroundImages(style, rect, borders, paddings, radii, aabbRect, context) {
        const layers = splitCssList(style.backgroundImage);

        if (layers.length === 0 || !isWorthPainting(aabbRect, context)) {
            return;
        }

        const parsedLayers = layers.map((layer) => {
            const urlMatch = /^url\(\s*(["']?)([\s\S]*)\1\s*\)$/.exec(layer);

            if (urlMatch && urlMatch[2].trim()) {
                return { kind: "url", url: urlMatch[2].trim() };
            }

            if (/^(repeating-)?(linear|radial)-gradient\(/i.test(layer)) {
                return { kind: "gradient", raw: layer };
            }

            return null;
        });

        if (!parsedLayers.some(Boolean)) {
            return;
        }

        const sizes = splitCssList(style.backgroundSize);
        const positionsX = splitCssList(style.backgroundPositionX);
        const positionsY = splitCssList(style.backgroundPositionY);
        const repeats = splitCssList(style.backgroundRepeat);
        const origins = splitCssList(style.backgroundOrigin);
        const clipAreas = splitCssList(style.backgroundClip);

        const borderBox = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
        const paddingBox = shrinkRect(borderBox, borders);
        const contentBox = shrinkRect(paddingBox, paddings);
        const boxes = { "border-box": borderBox, "padding-box": paddingBox, "content-box": contentBox };
        const localBorderBox = { x: 0, y: 0, w: rect.w, h: rect.h };
        const localPaddingBox = shrinkRect(localBorderBox, borders);
        const localContentBox = shrinkRect(localPaddingBox, paddings);
        const localBoxes = { "border-box": localBorderBox, "padding-box": localPaddingBox, "content-box": localContentBox };

        // Paint layers in reverse order (last layer in CSS is bottommost)
        for (let i = parsedLayers.length - 1; i >= 0; i--) {
            const layer = parsedLayers[i];

            if (!layer) {
                continue;
            }

            const originKey = origins[i % origins.length];
            const clipKey = clipAreas[i % clipAreas.length];
            const sizeVal = sizes[i % sizes.length];
            const posXVal = positionsX[i % positionsX.length];
            const posYVal = positionsY[i % positionsY.length];
            const repeatVal = repeats[i % repeats.length];

            if (layer.kind === "gradient") {
                const area = boxes[originKey] || paddingBox;
                const clipArea = boxes[clipKey] || borderBox;
                const size = computeBackgroundLayerSize(sizeVal, area.w, area.h, area);

                if (!(size.w > 0 && size.h > 0) || clipArea.w <= 0 || clipArea.h <= 0) {
                    continue;
                }

                const gx = area.x + resolveLength(posXVal, area.w - size.w);
                const gy = area.y + resolveLength(posYVal, area.h - size.h);
                const gradBox = { x: gx, y: gy, w: size.w, h: size.h };
                const gradData = parseCssGradient(layer.raw, gradBox);

                if (!gradData) {
                    continue;
                }

                const gradIndex = registerGradient(gradData);
                const clipRadii = (clipKey === "border-box" || !boxes[clipKey])
                    ? radii
                    : (clipKey === "padding-box")
                        ? insetRadiiByEdges(radii, borders, paddingBox)
                        : insetRadiiByEdges(radii, {
                            top: borders.top + paddings.top,
                            right: borders.right + paddings.right,
                            bottom: borders.bottom + paddings.bottom,
                            left: borders.left + paddings.left,
                        }, contentBox);

                pushItem({
                    type: "rect",
                    rect: rectData(clipArea),
                    gradient: gradIndex,
                    radii: clipRadii,
                }, context);
            } else if (layer.kind === "url") {
                const placeholder = pushItem({
                    type: "image",
                    rect: rectData(rect),
                    image: -1,
                    preserveAspectRatio: "none",
                    radii: radii,
                }, context);

                pendingTasks.push(loadImage(layer.url).then((image) => {
                    if (!image) {
                        return;
                    }

                    const area = localBoxes[originKey] || localPaddingBox;
                    const clipArea = localBoxes[clipKey] || localBorderBox;
                    const size = computeBackgroundLayerSize(sizeVal, image.naturalWidth, image.naturalHeight, area);

                    if (!(size.w > 0 && size.h > 0)) {
                        return;
                    }

                    const x = area.x + resolveLength(posXVal, area.w - size.w);
                    const y = area.y + resolveLength(posYVal, area.h - size.h);
                    const repeatTokens = repeatVal.split(/\s+/);
                    const repeatX = (repeatTokens[0] === "repeat-x") || (repeatTokens[0] !== "repeat-y" && repeatTokens[0] !== "no-repeat");
                    const repeatY = (repeatTokens[0] === "repeat-y") ||
                                    (repeatTokens.length > 1 ? repeatTokens[1] !== "no-repeat" : (repeatTokens[0] !== "repeat-x" && repeatTokens[0] !== "no-repeat"));

                    let scale = MAX_IMAGE_SCALE * Math.max(devicePixelRatio, 1);

                    if (rect.w * rect.h * scale * scale > MAX_CANVAS_AREA) {
                        scale = Math.sqrt(MAX_CANVAS_AREA / Math.max(rect.w * rect.h, 1));
                    }

                    const canvas = document.createElement("canvas");
                    canvas.width = Math.max(1, Math.round(rect.w * scale));
                    canvas.height = Math.max(1, Math.round(rect.h * scale));
                    const context2d = canvas.getContext("2d");
                    context2d.scale(scale, scale);

                    context2d.beginPath();
                    context2d.rect(clipArea.x, clipArea.y, clipArea.w, clipArea.h);
                    context2d.clip();

                    if (!repeatX && !repeatY) {
                        context2d.drawImage(image, x, y, size.w, size.h);
                    } else {
                        const pattern = context2d.createPattern(image, (repeatX && repeatY) ? "repeat" : (repeatX) ? "repeat-x" : "repeat-y");

                        if (!pattern) {
                            return;
                        }

                        const naturalWidth = image.naturalWidth || size.w;
                        const naturalHeight = image.naturalHeight || size.h;

                        pattern.setTransform(new DOMMatrix().translate(x, y).scale(size.w / naturalWidth, size.h / naturalHeight));
                        context2d.fillStyle = pattern;
                        context2d.fillRect(clipArea.x, clipArea.y, clipArea.w, clipArea.h);
                    }

                    try {
                        const preferJpeg = /^data:image\/jpe?g|\.jpe?g($|[?#])/i.test(layer.url) && !repeatX && !repeatY &&
                                           x <= 0 && y <= 0 && x + size.w >= rect.w && y + size.h >= rect.h;
                        const dataUrl = preferJpeg ? canvas.toDataURL("image/jpeg", 0.92) : canvas.toDataURL("image/png");
                        const idx = registerImage(dataUrl);
                        if (idx >= 0) {
                            placeholder.image = idx;
                        }
                    } catch (error) {
                        // Image from a different origin without CORS
                    }
                }));
            }
        }
    }

    ////////////////////////////////////////////////////////////////////////////
    // Stacking Contexts and Walking the Page
    ////////////////////////////////////////////////////////////////////////////

    const IGNORED_ELEMENTS = new Set(["head", "script", "style", "noscript", "template", "object", "embed", "frame", "frameset"]);

    function createStackingContext() {
        return {
            self: [],
            negZ: [],
            flow: [],
            positioned: [],
            posZ: [],
        };
    }

    function flattenStackingContext(sc, out) {
        for (const item of sc.self) {
            out.push(item);
        }

        sc.negZ.sort((a, b) => a.z - b.z);
        for (const entry of sc.negZ) {
            flattenStackingContext(entry.sc, out);
        }

        for (const item of sc.flow) {
            out.push(item);
        }

        for (const entry of sc.positioned) {
            if (entry.flowOnly) {
                for (const item of entry.flowOnly) {
                    out.push(item);
                }
            } else {
                flattenStackingContext(entry, out);
            }
        }

        sc.posZ.sort((a, b) => a.z - b.z);
        for (const entry of sc.posZ) {
            flattenStackingContext(entry.sc, out);
        }
    }

    function parseZIndex(value) {
        if (!value || value === "auto") {
            return null;
        }

        const n = parseInt(value, 10);

        return Number.isNaN(n) ? null : n;
    }

    function establishesFixedContainingBlock(style) {
        return (style.transform && style.transform !== "none") ||
               (style.filter && style.filter !== "none") ||
               (style.backdropFilter && style.backdropFilter !== "none") ||
               (style.perspective && style.perspective !== "none") ||
               (style.contain && /\b(paint|layout|strict|content)\b/.test(style.contain));
    }

    function createsStackingContext(element, style, parentDisplay, zIndex, opacity) {
        if (element === element.ownerDocument.documentElement) {
            return true;
        }

        const pos = style.position;

        if (pos === "fixed" || pos === "sticky") {
            return true;
        }

        if (zIndex !== null && (pos !== "static" || parentDisplay === "flex" || parentDisplay === "inline-flex" ||
                                parentDisplay === "grid" || parentDisplay === "inline-grid")) {
            return true;
        }

        if (opacity < 1 || establishesFixedContainingBlock(style) ||
            (style.clipPath && style.clipPath !== "none") ||
            (style.mixBlendMode && style.mixBlendMode !== "normal") ||
            style.isolation === "isolate") {
            return true;
        }

        return false;
    }

    function getChildNodes(node) {
        if (node.shadowRoot) {
            return node.shadowRoot.childNodes;
        }

        if (node.localName === "slot" && typeof node.assignedNodes === "function") {
            const assigned = node.assignedNodes({ flatten: true });

            if (assigned.length > 0) {
                return assigned;
            }
        }

        return node.childNodes;
    }

    function findCanvasBackgroundElement(doc, win) {
        const docEl = doc.documentElement;
        const body = doc.body;

        if (docEl) {
            const docStyle = win.getComputedStyle(docEl);
            if (parseColor(docStyle.backgroundColor) || (docStyle.backgroundImage && docStyle.backgroundImage !== "none")) {
                return docEl;
            }
        }

        if (body) {
            const bodyStyle = win.getComputedStyle(body);
            if (parseColor(bodyStyle.backgroundColor) || (bodyStyle.backgroundImage && bodyStyle.backgroundImage !== "none")) {
                return body;
            }
        }

        return null;
    }

    function paintIframe(iframe, style, rect, borders, paddings, radii, aabbRect, context, sc) {
        if (context.depth >= MAX_IFRAME_DEPTH || !isWorthPainting(aabbRect, context)) {
            return;
        }

        let iframeDoc, iframeWin;

        try {
            iframeDoc = iframe.contentDocument;
            iframeWin = iframe.contentWindow;
            if (!iframeDoc || !iframeWin || !iframeDoc.documentElement) {
                return;
            }
        } catch (error) {
            return; // Cross-origin iframe
        }

        const contentRect = shrinkRect(shrinkRect(rect, borders), paddings);

        if (contentRect.w <= 0 || contentRect.h <= 0) {
            return;
        }

        const innerEdges = {
            top: borders.top + paddings.top,
            right: borders.right + paddings.right,
            bottom: borders.bottom + paddings.bottom,
            left: borders.left + paddings.left,
        };
        const contentRadii = insetRadiiByEdges(radii, innerEdges, contentRect);
        const iframeClip = addClip(context.clip, contentRect, contentRadii);
        const iframeSC = createStackingContext();
        const iframeBgEl = findCanvasBackgroundElement(iframeDoc, iframeWin);

        const iframeContext = {
            doc: iframeDoc,
            win: iframeWin,
            offsetX: contentRect.x,
            offsetY: contentRect.y,
            clip: iframeClip,
            absClip: iframeClip,
            fixedClip: iframeClip,
            opacity: context.opacity,
            decoration: "",
            linear: context.linear,
            transform: null,
            parentDisplay: "block",
            canvasBgElement: iframeBgEl,
            target: iframeSC.self,
            depth: context.depth + 1,
        };

        if (iframeBgEl) {
            const bgStyle = iframeWin.getComputedStyle(iframeBgEl);
            const bgColor = parseColor(bgStyle.backgroundColor);

            if (bgColor) {
                pushItem({
                    type: "rect",
                    rect: rectData(contentRect),
                    fill: bgColor,
                    radii: null,
                }, iframeContext);
            }

            if (bgStyle.backgroundImage && bgStyle.backgroundImage !== "none") {
                paintBackgroundImages(bgStyle, contentRect, { top: 0, right: 0, bottom: 0, left: 0 },
                                      { top: 0, right: 0, bottom: 0, left: 0 }, null, contentRect, iframeContext);
            }
        }

        walkElement(iframeDoc.documentElement, { ...iframeContext, target: iframeSC.flow }, iframeSC);
        sc.positioned.push(iframeSC);
    }

    function walkElement(element, context, sc) {
        const tagName = element.localName;

        if (IGNORED_ELEMENTS.has(tagName)) {
            return;
        }

        const style = context.win.getComputedStyle(element);

        if (style.display === "none") {
            return;
        }

        const rawOpacity = parseFloat(style.opacity);
        const elementOpacity = Number.isNaN(rawOpacity) ? 1 : rawOpacity;
        const opacity = context.opacity * elementOpacity;

        if (opacity <= 0) {
            return;
        }

        // Compute cumulative 2D affine linear transform
        const localLinear = parseTransformLinear(style.transform);

        if (!localLinear) {
            // Non-affine 3D transform: fall back to parent linear
        }

        const linear = localLinear ? multiplyLinear(context.linear, localLinear) : context.linear;

        // Skip degenerate transforms (e.g. scale(0))
        if (Math.abs(linear[0] * linear[3] - linear[1] * linear[2]) < 1e-6) {
            return;
        }

        // Determine stacking context & paint bucket
        const zIndex = parseZIndex(style.zIndex);
        const isRoot = element === context.doc.documentElement;
        const isPositioned = style.position !== "static";
        const isSC = !isRoot && createsStackingContext(element, style, context.parentDisplay, zIndex, elementOpacity);

        let activeSC = sc;
        let selfTarget = context.target;
        let flowTarget = context.target;

        if (isRoot) {
            selfTarget = sc.self;
            flowTarget = sc.flow;
        } else if (isSC) {
            activeSC = createStackingContext();
            selfTarget = activeSC.self;
            flowTarget = activeSC.flow;

            if (zIndex !== null && zIndex < 0) {
                sc.negZ.push({ z: zIndex, sc: activeSC });
            } else if (zIndex !== null && zIndex > 0) {
                sc.posZ.push({ z: zIndex, sc: activeSC });
            } else {
                sc.positioned.push(activeSC);
            }
        } else if (isPositioned) {
            const bucket = [];
            sc.positioned.push({ flowOnly: bucket });
            selfTarget = bucket;
            flowTarget = bucket;
        }

        // Determine active clip respecting CSS containing blocks
        let clip;
        if (style.position === "fixed") {
            clip = context.fixedClip;
        } else if (style.position === "absolute") {
            clip = context.absClip;
        } else {
            clip = context.clip;
        }

        const isVisible = style.visibility === "visible";
        const hasBox = style.display !== "contents";
        const aabbRect = hasBox ? toDocumentRect(element.getBoundingClientRect(), context) : null;

        // Apply CSS `clip: rect(...)` and `clip-path: inset(...)`
        if (hasBox) {
            const cssClip = getElementCssClip(style, aabbRect);
            if (cssClip) {
                clip = addClip(clip, cssClip.rect, cssClip.radii);
            }
        }

        const box = hasBox ? getTransformedBox(element, style, aabbRect, linear) : null;
        const rect = box ? box.rect : null;
        const borders = hasBox ? getBorderWidths(style) : null;
        const paddings = hasBox ? getPaddings(style) : null;
        const radii = hasBox ? getRadii(style, rect) : null;

        // Text decorations (e.g. underline) propagate to descendants' text,
        // except for atomic inline-level, floating, and absolutely positioned ones
        const isolatesDecorations = style.display.startsWith("inline-") || style.float !== "none" ||
                                    style.position === "absolute" || style.position === "fixed";
        const ownDecoration = getTextDecoration(style);
        const inheritedDecoration = isolatesDecorations ? "" : context.decoration;
        const decoration = [...new Set((inheritedDecoration + " " + ownDecoration).split(" ").filter(Boolean))].join(" ");

        const ownContext = {
            ...context,
            clip: clip,
            opacity: opacity,
            decoration: decoration,
            linear: linear,
            transform: box ? box.transform : null,
            target: selfTarget,
        };

        if (hasBox && isVisible) {
            const shadows = parseBoxShadows(style.boxShadow);

            if (shadows.length > 0) {
                paintOuterBoxShadows(shadows, rect, radii, aabbRect, ownContext);
            }

            if (element !== context.canvasBgElement) {
                paintBackgroundColor(style, rect, radii, aabbRect, ownContext);

                if (style.backgroundImage && style.backgroundImage !== "none") {
                    paintBackgroundImages(style, rect, borders, paddings, radii, aabbRect, ownContext);
                }
            }

            if (shadows.length > 0) {
                paintInsetBoxShadows(shadows, rect, borders, radii, aabbRect, ownContext);
            }

            // Always paint borders (even on canvasBackgroundElement, e.g. body border-top)
            paintBorders(style, rect, borders, radii, aabbRect, ownContext);

            if (style.display === "list-item") {
                paintListMarker(element, style, rect, borders, paddings, aabbRect, ownContext);
            }
        }

        // Replaced elements (always return even when visibility: hidden so fallback children aren't walked)
        if (element.namespaceURI === SVG_NS) {
            if (hasBox && isVisible && tagName === "svg") {
                paintInlineSvg(element, style, rect, borders, paddings, radii, aabbRect, ownContext);
            }
            return;
        }

        if (tagName === "iframe") {
            if (hasBox && isVisible) {
                paintIframe(element, style, rect, borders, paddings, radii, aabbRect, ownContext, activeSC);
            }
            return;
        }

        if (tagName === "img" || tagName === "canvas" || tagName === "video") {
            if (hasBox && isVisible) {
                paintImage(element, style, rect, borders, paddings, radii, aabbRect, ownContext);
            }
            return;
        }

        if (tagName === "input" || tagName === "textarea" || tagName === "select") {
            if (hasBox && isVisible) {
                paintFormControl(element, style, rect, borders, paddings, aabbRect, ownContext);
            }
            return;
        }

        // Elements that don't let their contents overflow clip their descendants to their padding box
        let childClip = clip;

        if (hasBox && element !== context.doc.documentElement && element !== context.doc.body) {
            const clipX = style.overflowX !== "visible";
            const clipY = style.overflowY !== "visible";

            if (clipX || clipY) {
                const padBox = shrinkRect(aabbRect, borders);
                const overflowRect = {
                    x: clipX ? padBox.x : -1e6,
                    y: clipY ? padBox.y : -1e6,
                    w: clipX ? padBox.w : 2e6,
                    h: clipY ? padBox.h : 2e6,
                };
                const clipRadii = (clipX && clipY && isIdentityLinear(linear))
                    ? insetRadiiByEdges(radii, borders, padBox)
                    : null;

                childClip = addClip(childClip, overflowRect, clipRadii);
            }
        }

        const isFixedCB = establishesFixedContainingBlock(style);
        const childAbsClip = (isPositioned || isFixedCB) ? childClip : context.absClip;
        const childFixedClip = isFixedCB ? childClip : context.fixedClip;

        const childContext = {
            ...context,
            clip: childClip,
            absClip: childAbsClip,
            fixedClip: childFixedClip,
            opacity: opacity,
            decoration: decoration,
            linear: linear,
            transform: null,
            parentDisplay: style.display,
            target: flowTarget,
        };

        // Paint ::before pseudo-element
        if (hasBox && isVisible) {
            paintPseudoElement(element, "::before", style, rect, borders, paddings, aabbRect, { ...ownContext, clip: childClip, target: flowTarget }, activeSC);
        }

        // Walk child nodes (respecting flex/grid `order` property)
        let children = Array.from(getChildNodes(element));
        const isFlexOrGrid = style.display === "flex" || style.display === "inline-flex" ||
                             style.display === "grid" || style.display === "inline-grid";

        if (isFlexOrGrid && children.length > 1) {
            const withOrder = children.map((child, idx) => ({
                child,
                idx,
                order: (child.nodeType === Node.ELEMENT_NODE) ? (parseInt(context.win.getComputedStyle(child).order, 10) || 0) : 0,
            }));

            if (withOrder.some((entry) => entry.order !== 0)) {
                withOrder.sort((a, b) => (a.order - b.order) || (a.idx - b.idx));
                children = withOrder.map((entry) => entry.child);
            }
        }

        for (const child of children) {
            if (child.nodeType === Node.ELEMENT_NODE) {
                walkElement(child, childContext, activeSC);
            } else if (child.nodeType === Node.TEXT_NODE) {
                processTextNode(child, style, childContext);
            }
        }

        // Paint ::after pseudo-element
        if (hasBox && isVisible) {
            paintPseudoElement(element, "::after", style, rect, borders, paddings, aabbRect, { ...ownContext, clip: childClip, target: flowTarget }, activeSC);
        }
    }

    ////////////////////////////////////////////////////////////////////////////
    // Post-processing: Prune Unreferenced Clips and Images
    ////////////////////////////////////////////////////////////////////////////

    function pruneUnusedResources(paintedItems) {
        // Prune clips (preserving parent chains)
        const usedClip = new Array(clips.length).fill(false);

        for (const item of paintedItems) {
            let c = item.clip;
            while (c >= 0 && !usedClip[c]) {
                usedClip[c] = true;
                c = clips[c].data.parent;
            }
        }

        const clipRemap = new Array(clips.length).fill(-1);
        const prunedClips = [];

        for (let i = 0; i < clips.length; i++) {
            if (usedClip[i]) {
                clipRemap[i] = prunedClips.length;
                const d = clips[i].data;
                prunedClips.push({
                    rect: d.rect,
                    radii: d.radii,
                    parent: (d.parent >= 0) ? clipRemap[d.parent] : -1,
                });
            }
        }

        for (const item of paintedItems) {
            if (item.clip >= 0) {
                item.clip = clipRemap[item.clip];
            }
        }

        return prunedClips;
    }

    ////////////////////////////////////////////////////////////////////////////

    (async () => {
        const documentElement = document.documentElement;
        const body = document.body;

        if (!documentElement) {
            throw new Error("Document has no root element");
        }

        const width = Math.max(
            documentElement.scrollWidth, documentElement.clientWidth,
            body ? body.scrollWidth : 0, body ? body.clientWidth : 0
        );
        const height = Math.max(
            documentElement.scrollHeight, documentElement.clientHeight,
            body ? body.scrollHeight : 0, body ? body.clientHeight : 0
        );

        documentBounds = { x: 0, y: 0, w: width, h: height };

        const rootSC = createStackingContext();
        const canvasBgElement = findCanvasBackgroundElement(document, window);
        const rootContext = {
            doc: document,
            win: window,
            offsetX: window.scrollX,
            offsetY: window.scrollY,
            clip: -1,
            absClip: -1,
            fixedClip: -1,
            opacity: 1,
            decoration: "",
            linear: IDENTITY_LINEAR,
            transform: null,
            parentDisplay: "block",
            canvasBgElement: canvasBgElement,
            target: rootSC.self,
            depth: 0,
        };

        // The root element's background (or the body's, if the root has none) paints the entire canvas
        if (canvasBgElement) {
            const bgStyle = window.getComputedStyle(canvasBgElement);
            const bgColor = parseColor(bgStyle.backgroundColor);

            if (bgColor) {
                pushItem({
                    type: "rect",
                    rect: [0, 0, round(width), round(height)],
                    fill: bgColor,
                    radii: null,
                }, rootContext);
            }

            if (bgStyle.backgroundImage && bgStyle.backgroundImage !== "none") {
                const zeroEdges = { top: 0, right: 0, bottom: 0, left: 0 };
                paintBackgroundImages(bgStyle, documentBounds, zeroEdges, zeroEdges, null, documentBounds, rootContext);
            }
        }

        state.stage = "walking";
        walkElement(documentElement, { ...rootContext, target: rootSC.flow }, rootSC);

        if (pendingTasks.length > 0) {
            state.stage = "waiting-tasks";
            state.pending = pendingTasks.length;

            await new Promise((resolve) => {
                let remaining = pendingTasks.length;
                let settled = false;
                let timerId = null;

                const finish = () => {
                    if (!settled) {
                        settled = true;
                        state.finishNow = null;
                        if (timerId !== null && typeof clearTimeout === "function") {
                            clearTimeout(timerId);
                        }
                        resolve();
                    }
                };

                state.finishNow = finish;

                if (typeof setTimeout === "function") {
                    timerId = setTimeout(finish, TASKS_WAIT_TIMEOUT_MS);
                }

                for (const task of pendingTasks) {
                    Promise.resolve(task).then(
                        () => {
                            state.pending = --remaining;
                            if (remaining === 0) {
                                finish();
                            }
                        },
                        () => {
                            state.pending = --remaining;
                            if (remaining === 0) {
                                finish();
                            }
                        }
                    );
                }
            });
        }

        state.stage = "serializing";

        const allItems = [];
        flattenStackingContext(rootSC, allItems);

        const paintedItems = allItems.filter((item) => item.type !== "image" || item.image >= 0);
        const prunedClips = pruneUnusedResources(paintedItems);

        return {
            version: 2,
            width: round(width),
            height: round(height),
            clips: prunedClips,
            images: images,
            gradients: gradients,
            items: paintedItems,
            skippedImages: skippedImageCount + (allItems.length - paintedItems.length),
        };
    })().then((result) => {
        state.result = JSON.stringify(result);
        state.stage = "done";
        state.done = true;
    }).catch((error) => {
        state.error = String((error && error.message) || error);
        state.stage = "error";
        state.done = true;
    });
    } catch (error) {
        state.error = String((error && error.message) || error);
        state.stage = "error";
        state.done = true;
    }
})();
