#include <algorithm>
#include <cmath>

#include <QBuffer>
#include <QImage>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonParseError>
#include <QJsonValue>
#include <QRectF>
#include <QRegularExpression>
#include <QStringList>
#include <QVector>
#include <QXmlStreamWriter>

#include "svgsnapshot.hpp"

namespace {

const QString SVG_NS = QStringLiteral("http://www.w3.org/2000/svg");
const QString XLINK_NS = QStringLiteral("http://www.w3.org/1999/xlink");

const qreal MAX_COORDINATE = 10000000; // Anything beyond that is nonsense
const qreal MAX_BLUR_STD_DEV = 200;
const int MAX_TEXT_LENGTH = 100000;
const int MAX_FONT_FAMILY_LENGTH = 1000;
const int MAX_POLYGON_COORDS = 512;
const int MAX_CLIP_DEPTH = 64;
const int MAX_IMAGE_DIMENSION = 16384;
const int MAX_IMAGE_BASE64_LENGTH = 64 * 1024 * 1024;
const int MAX_GRADIENT_STOPS = 128;

enum ItemType {
    RectItem,
    BorderItem,
    LineItem,
    PolygonItem,
    TextItem,
    ImageItem,
};

struct ClipDef {
    QRectF rect;
    QVector<qreal> radii;
    int parent = -1;
};

struct ImageResource {
    QByteArray data; // Decoded and re-encoded PNG or JPEG data
    QString mimeType;
    int width = 0;
    int height = 0;
    int sharedUseCount = 0;
    bool valid = false;
};

struct GradientStop {
    qreal offset = 0;
    QColor color;
};

struct GradientDef {
    bool isRadial = false;
    bool valid = false;
    qreal x1 = 0;
    qreal y1 = 0;
    qreal x2 = 0;
    qreal y2 = 0;
    qreal cx = 0;
    qreal cy = 0;
    qreal r = 0;
    QVector<GradientStop> stops;
};

struct Item {
    ItemType type = RectItem;
    int clip = -1;
    qreal opacity = 1;
    bool hasTransform = false;
    qreal transform[6] = { 1, 0, 0, 1, 0, 0 };

    // Rectangles, borders, and images
    QRectF rect;
    QVector<qreal> radii; // Empty if no rounded corners
    int gradient = -1;    // Optional gradient index for RectItem
    int blurFilter = -1;  // Optional Gaussian blur filter index
    qreal blur = 0;

    // Fill color of rectangles/polygons/text, stroke color of borders/lines
    QColor color;
    bool hasFill = false;

    // Stroke (borders, lines, polygons)
    QColor strokeColor;
    bool hasStroke = false;
    qreal strokeWidth = 0;
    QString dash;
    QString lineCap;
    QString lineJoin;

    // Lines
    qreal x1 = 0;
    qreal y1 = 0;
    qreal x2 = 0;
    qreal y2 = 0;

    // Polygons / polylines
    QVector<qreal> points;
    bool closed = true;

    // Text
    qreal x = 0;
    qreal y = 0;
    qreal width = 0;
    qreal fontSize = 0;
    qreal letterSpacing = 0;
    QString text;
    QString fontFamily;
    QString fontWeight;
    QString fontStyle;
    QString decoration;

    // Images
    int imageIndex = -1;
    QString preserveAspectRatio;
    int roundedClip = -1;
};

// Formats a number using at most the given decimal places, without trailing zeros
QString num(const qreal value, const int precision = 2)
{
    QString string = QString::number(value, 'f', precision);

    if (string.contains(QLatin1Char('.'))) {
        while (string.endsWith(QLatin1Char('0'))) {
            string.chop(1);
        }

        if (string.endsWith(QLatin1Char('.'))) {
            string.chop(1);
        }
    }

    return (string == QStringLiteral("-0")) ? QStringLiteral("0") : string;
}

bool readNumber(const QJsonValue& value, qreal* result)
{
    if (!value.isDouble()) {
        return false;
    }

    const qreal number = value.toDouble();

    if (!std::isfinite(number) || std::fabs(number) > MAX_COORDINATE) {
        return false;
    }

    *result = number;

    return true;
}

bool readRect(const QJsonValue& value, QRectF* result)
{
    const QJsonArray array = value.toArray();
    qreal x, y, width, height;

    if (!value.isArray() || array.size() != 4
        || !readNumber(array[0], &x) || !readNumber(array[1], &y)
        || !readNumber(array[2], &width) || !readNumber(array[3], &height)
        || width < 0 || height < 0) {
        return false;
    }

    *result = QRectF(x, y, width, height);

    return true;
}

// Colors come as [red, green, blue, alpha], with alpha being in the range of 0 to 1
bool readColor(const QJsonValue& value, QColor* result)
{
    const QJsonArray array = value.toArray();
    qreal components[4];

    if (!value.isArray() || array.size() != 4) {
        return false;
    }

    for (int i = 0; i < 4; i++) {
        if (!readNumber(array[i], &components[i])) {
            return false;
        }
    }

    QColor color = QColor::fromRgb(qBound(0, qRound(components[0]), 255),
                                   qBound(0, qRound(components[1]), 255),
                                   qBound(0, qRound(components[2]), 255));
    color.setAlphaF(qBound(qreal(0.0), components[3], qreal(1.0)));

    if (color.alpha() == 0) {
        return false;
    }

    *result = color;

    return true;
}

// Corner radii come either as null, or as [top-left, top-right, bottom-right, bottom-left]
QVector<qreal> readRadii(const QJsonValue& value)
{
    const QJsonArray array = value.toArray();
    QVector<qreal> radii;

    if (!value.isArray() || array.size() != 4) {
        return radii;
    }

    bool hasAny = false;

    for (int i = 0; i < 4; i++) {
        qreal radius;

        if (!readNumber(array[i], &radius) || radius < 0) {
            return QVector<qreal>();
        }

        radii.append(radius);
        hasAny = hasAny || radius > 0;
    }

    return (hasAny) ? radii : QVector<qreal>();
}

bool readTransform(const QJsonValue& value, qreal out[6])
{
    if (!value.isArray()) {
        return false;
    }

    const QJsonArray array = value.toArray();

    if (array.size() != 6) {
        return false;
    }

    for (int i = 0; i < 6; i++) {
        if (!readNumber(array[i], &out[i])) {
            return false;
        }
    }

    // Reject degenerate matrices (zero determinant)
    const qreal det = out[0] * out[3] - out[1] * out[2];

    if (std::fabs(det) < 1e-9) {
        return false;
    }

    return true;
}

// Strips characters that aren't allowed in XML (as well as line breaks, all text items are single-line)
QString sanitizeText(const QString& text, const int maxLength)
{
    QString result;
    result.reserve(qMin(text.size(), maxLength));

    for (int i = 0; i < text.size() && result.size() < maxLength; i++) {
        const QChar character = text.at(i);
        const uint code = character.unicode();

        if (character.isHighSurrogate()) {
            if (i + 1 < text.size() && text.at(i + 1).isLowSurrogate()) {
                result += character;
                result += text.at(++i);
            }

            continue; // Lone surrogates get dropped
        }

        if (character.isLowSurrogate() || code == 0xFFFE || code == 0xFFFF) {
            continue;
        }

        if (code == 0x9 || code == 0xA || code == 0xD) {
            result += QLatin1Char(' ');
        } else if (code >= 0x20) {
            result += character;
        }
    }

    return result;
}

// Returns the value if it fully matches the pattern, otherwise the fallback
QString allowOnly(const QString& value, const QRegularExpression& pattern, const QString& fallback)
{
    return (pattern.match(value).hasMatch()) ? value : fallback;
}

// Accepts only base64-encoded PNG and JPEG data URLs, decodes them, and re-encodes to strip any metadata/junk
ImageResource readImageResource(const QJsonValue& value)
{
    static const QRegularExpression dataUrlPattern(QStringLiteral("^data:image/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$"));

    ImageResource resource;
    const QString str = value.toString();

    if (str.size() > MAX_IMAGE_BASE64_LENGTH) {
        return resource;
    }

    const QRegularExpressionMatch match = dataUrlPattern.match(str);

    if (!match.hasMatch()) {
        return resource;
    }

    const QString format = match.captured(1);
    const char* qtFormat = (format == QStringLiteral("png")) ? "PNG" : "JPEG";
    const QByteArray decoded = QByteArray::fromBase64(match.captured(2).toLatin1());
    QImage image;

    if (!image.loadFromData(decoded, qtFormat)
        || image.isNull()
        || image.width() <= 0 || image.height() <= 0
        || image.width() > MAX_IMAGE_DIMENSION || image.height() > MAX_IMAGE_DIMENSION) {
        return resource;
    }

    QByteArray reencoded;
    QBuffer buffer(&reencoded);

    if (!buffer.open(QIODevice::WriteOnly) || !image.save(&buffer, qtFormat, (format == QStringLiteral("jpeg")) ? 92 : -1)) {
        return resource;
    }

    resource.data = reencoded;
    resource.mimeType = QStringLiteral("image/") + format;
    resource.width = image.width();
    resource.height = image.height();
    resource.valid = true;

    return resource;
}

ClipDef readClipDef(const QJsonValue& value, const int clipIndex)
{
    ClipDef def;

    if (value.isArray()) {
        // v1 format: [x, y, w, h]
        readRect(value, &def.rect);
    } else if (value.isObject()) {
        // v2 format: { rect, radii, parent }
        const QJsonObject obj = value.toObject();

        if (readRect(obj.value(QStringLiteral("rect")), &def.rect)) {
            def.radii = readRadii(obj.value(QStringLiteral("radii")));
            const int parent = obj.value(QStringLiteral("parent")).toInt(-1);

            // Strictly require parent < clipIndex so clip chains are acyclic by construction
            if (parent >= 0 && parent < clipIndex) {
                def.parent = parent;
            }
        }
    }

    return def;
}

GradientDef readGradientDef(const QJsonValue& value)
{
    GradientDef def;

    if (!value.isObject()) {
        return def;
    }

    const QJsonObject obj = value.toObject();
    const QString type = obj.value(QStringLiteral("type")).toString();

    if (type == QStringLiteral("linear")) {
        if (!readNumber(obj.value(QStringLiteral("x1")), &def.x1)
            || !readNumber(obj.value(QStringLiteral("y1")), &def.y1)
            || !readNumber(obj.value(QStringLiteral("x2")), &def.x2)
            || !readNumber(obj.value(QStringLiteral("y2")), &def.y2)) {
            return def;
        }
        def.isRadial = false;
    } else if (type == QStringLiteral("radial")) {
        if (!readNumber(obj.value(QStringLiteral("cx")), &def.cx)
            || !readNumber(obj.value(QStringLiteral("cy")), &def.cy)
            || !readNumber(obj.value(QStringLiteral("r")), &def.r)
            || def.r <= 0) {
            return def;
        }
        def.isRadial = true;
    } else {
        return def;
    }

    const QJsonArray stopsArray = obj.value(QStringLiteral("stops")).toArray();

    for (const QJsonValue& stopVal : stopsArray) {
        if (def.stops.size() >= MAX_GRADIENT_STOPS) {
            break;
        }

        const QJsonObject stopObj = stopVal.toObject();
        GradientStop stop;

        if (!readNumber(stopObj.value(QStringLiteral("offset")), &stop.offset)) {
            continue;
        }

        // Gradient stops may have 0 alpha (e.g. fading to transparent)
        const QJsonArray colorArr = stopObj.value(QStringLiteral("color")).toArray();
        qreal c[4];

        if (colorArr.size() != 4
            || !readNumber(colorArr[0], &c[0]) || !readNumber(colorArr[1], &c[1])
            || !readNumber(colorArr[2], &c[2]) || !readNumber(colorArr[3], &c[3])) {
            continue;
        }

        stop.offset = qBound(qreal(0.0), stop.offset, qreal(1.0));
        stop.color = QColor::fromRgb(qBound(0, qRound(c[0]), 255),
                                     qBound(0, qRound(c[1]), 255),
                                     qBound(0, qRound(c[2]), 255));
        stop.color.setAlphaF(qBound(qreal(0.0), c[3], qreal(1.0)));
        def.stops.append(stop);
    }

    def.valid = def.stops.size() >= 2;

    return def;
}

int registerBlurFilter(QVector<qreal>& blurFilters, const qreal stdDev)
{
    const qreal clamped = qBound(qreal(0.0), stdDev, MAX_BLUR_STD_DEV);

    if (clamped <= 0) {
        return -1;
    }

    for (int i = 0; i < blurFilters.size(); i++) {
        if (std::fabs(blurFilters[i] - clamped) < 0.01) {
            return i;
        }
    }

    blurFilters.append(clamped);

    return blurFilters.size() - 1;
}

bool parseItem(const QJsonObject& object,
               const int clipCount,
               const QVector<GradientDef>& gradients,
               QVector<ImageResource>& images,
               QVector<qreal>& blurFilters,
               Item* item)
{
    static const QRegularExpression fontWeightPattern(QStringLiteral("^(normal|bold|bolder|lighter|\\d{1,4})$"));
    static const QRegularExpression fontStylePattern(QStringLiteral("^(normal|italic|oblique)$"));
    static const QRegularExpression dashPattern(QStringLiteral("^(solid|dashed|dotted)$"));
    static const QRegularExpression lineCapPattern(QStringLiteral("^(butt|round|square)$"));
    static const QRegularExpression lineJoinPattern(QStringLiteral("^(miter|round|bevel)$"));
    static const QRegularExpression preserveAspectRatioPattern(QStringLiteral("^(none|x(Min|Mid|Max)Y(Min|Mid|Max) (meet|slice))$"));

    const QString type = object.value(QStringLiteral("type")).toString();

    item->clip = object.value(QStringLiteral("clip")).toInt(-1);
    if (item->clip < -1 || item->clip >= clipCount) {
        item->clip = -1;
    }

    if (!readNumber(object.value(QStringLiteral("opacity")), &item->opacity)) {
        item->opacity = 1;
    }
    item->opacity = qBound(qreal(0.0), item->opacity, qreal(1.0));

    if (item->opacity <= 0) {
        return false;
    }

    if (object.contains(QStringLiteral("transform")) && !object.value(QStringLiteral("transform")).isNull()) {
        item->hasTransform = readTransform(object.value(QStringLiteral("transform")), item->transform);
    }

    if (type == QStringLiteral("rect")) {
        item->type = RectItem;
        item->radii = readRadii(object.value(QStringLiteral("radii")));

        if (!readRect(object.value(QStringLiteral("rect")), &item->rect)) {
            return false;
        }

        if (readNumber(object.value(QStringLiteral("blur")), &item->blur) && item->blur > 0) {
            item->blurFilter = registerBlurFilter(blurFilters, item->blur);
        }

        const int gradIdx = object.value(QStringLiteral("gradient")).toInt(-1);
        if (gradIdx >= 0 && gradIdx < gradients.size() && gradients[gradIdx].valid) {
            item->gradient = gradIdx;
            return true;
        }

        return readColor(object.value(QStringLiteral("fill")), &item->color);
    } else if (type == QStringLiteral("border")) {
        item->type = BorderItem;
        item->radii = readRadii(object.value(QStringLiteral("radii")));
        item->dash = allowOnly(object.value(QStringLiteral("dash")).toString(), dashPattern, QStringLiteral("solid"));

        if (readNumber(object.value(QStringLiteral("blur")), &item->blur) && item->blur > 0) {
            item->blurFilter = registerBlurFilter(blurFilters, item->blur);
        }

        return readRect(object.value(QStringLiteral("rect")), &item->rect)
               && readColor(object.value(QStringLiteral("color")), &item->color)
               && readNumber(object.value(QStringLiteral("width")), &item->strokeWidth) && item->strokeWidth > 0;
    } else if (type == QStringLiteral("line")) {
        item->type = LineItem;
        item->dash = allowOnly(object.value(QStringLiteral("dash")).toString(), dashPattern, QStringLiteral("solid"));
        item->lineCap = allowOnly(object.value(QStringLiteral("cap")).toString(), lineCapPattern, QStringLiteral("butt"));

        return readNumber(object.value(QStringLiteral("x1")), &item->x1)
               && readNumber(object.value(QStringLiteral("y1")), &item->y1)
               && readNumber(object.value(QStringLiteral("x2")), &item->x2)
               && readNumber(object.value(QStringLiteral("y2")), &item->y2)
               && readColor(object.value(QStringLiteral("color")), &item->color)
               && readNumber(object.value(QStringLiteral("width")), &item->strokeWidth) && item->strokeWidth > 0;
    } else if (type == QStringLiteral("polygon")) {
        item->type = PolygonItem;
        item->closed = object.value(QStringLiteral("closed")).toBool(true);
        item->lineCap = allowOnly(object.value(QStringLiteral("lineCap")).toString(), lineCapPattern, QStringLiteral("butt"));
        item->lineJoin = allowOnly(object.value(QStringLiteral("lineJoin")).toString(), lineJoinPattern, QStringLiteral("miter"));

        const QJsonArray pts = object.value(QStringLiteral("points")).toArray();

        if (pts.size() < 4 || pts.size() > MAX_POLYGON_COORDS || (pts.size() % 2) != 0) {
            return false;
        }

        item->points.reserve(pts.size());
        for (const QJsonValue& coord : pts) {
            qreal v;
            if (!readNumber(coord, &v)) {
                return false;
            }
            item->points.append(v);
        }

        item->hasFill = readColor(object.value(QStringLiteral("fill")), &item->color);
        item->hasStroke = readColor(object.value(QStringLiteral("stroke")), &item->strokeColor)
                          && readNumber(object.value(QStringLiteral("strokeWidth")), &item->strokeWidth)
                          && item->strokeWidth > 0;

        return item->hasFill || item->hasStroke;
    } else if (type == QStringLiteral("text")) {
        item->type = TextItem;
        item->text = sanitizeText(object.value(QStringLiteral("text")).toString(), MAX_TEXT_LENGTH);
        item->fontFamily = sanitizeText(object.value(QStringLiteral("fontFamily")).toString(), MAX_FONT_FAMILY_LENGTH);
        item->fontWeight = allowOnly(object.value(QStringLiteral("fontWeight")).toString(), fontWeightPattern, QStringLiteral("normal"));

        const QString rawFontStyle = object.value(QStringLiteral("fontStyle")).toString().section(QLatin1Char(' '), 0, 0);
        item->fontStyle = allowOnly(rawFontStyle, fontStylePattern, QStringLiteral("normal"));

        QStringList decorations;
        for (const QString& decoration : object.value(QStringLiteral("decoration")).toString().split(QLatin1Char(' '))) {
            if ((decoration == QStringLiteral("underline")
                 || decoration == QStringLiteral("line-through")
                 || decoration == QStringLiteral("overline"))
                && !decorations.contains(decoration)) {
                decorations.append(decoration);
            }
        }
        item->decoration = decorations.join(QLatin1Char(' '));

        if (readNumber(object.value(QStringLiteral("letterSpacing")), &item->letterSpacing)) {
            item->letterSpacing = qBound(qreal(-1000.0), item->letterSpacing, qreal(1000.0));
        }

        const bool hasVisibleText = !item->text.isEmpty()
                                    && (!item->text.trimmed().isEmpty() || !item->decoration.isEmpty());

        return hasVisibleText
               && readNumber(object.value(QStringLiteral("x")), &item->x)
               && readNumber(object.value(QStringLiteral("y")), &item->y)
               && readNumber(object.value(QStringLiteral("width")), &item->width) && item->width >= 0
               && readNumber(object.value(QStringLiteral("fontSize")), &item->fontSize) && item->fontSize > 0
               && readColor(object.value(QStringLiteral("fill")), &item->color);
    } else if (type == QStringLiteral("image")) {
        item->type = ImageItem;
        item->radii = readRadii(object.value(QStringLiteral("radii")));
        item->preserveAspectRatio = allowOnly(object.value(QStringLiteral("preserveAspectRatio")).toString(),
                                              preserveAspectRatioPattern,
                                              QStringLiteral("none"));

        if (!readRect(object.value(QStringLiteral("rect")), &item->rect) || item->rect.isEmpty()) {
            return false;
        }

        // v2 indexed image table
        if (object.contains(QStringLiteral("image")) && object.value(QStringLiteral("image")).isDouble()) {
            const int idx = object.value(QStringLiteral("image")).toInt(-1);
            if (idx >= 0 && idx < images.size() && images[idx].valid) {
                item->imageIndex = idx;
                if (item->preserveAspectRatio == QStringLiteral("none")) {
                    images[idx].sharedUseCount++;
                }
                return true;
            }
            return false;
        }

        // v1 inline href fallback
        ImageResource res = readImageResource(object.value(QStringLiteral("href")));
        if (res.valid) {
            item->imageIndex = images.size();
            images.append(res);
            return true;
        }

        return false;
    }

    return false;
}

// Clamps corner radii to prevent self-intersecting SVG paths even on malformed inputs
QVector<qreal> clampRadiiToRect(const QRectF& rect, const QVector<qreal>& radii)
{
    if (radii.size() != 4 || rect.width() <= 0 || rect.height() <= 0) {
        return QVector<qreal>();
    }

    const qreal factor = std::min({
        qreal(1.0),
        rect.width() / std::max(radii[0] + radii[1], qreal(1e-6)),
        rect.width() / std::max(radii[3] + radii[2], qreal(1e-6)),
        rect.height() / std::max(radii[0] + radii[3], qreal(1e-6)),
        rect.height() / std::max(radii[1] + radii[2], qreal(1e-6)),
    });

    QVector<qreal> clamped(4);
    bool hasAny = false;

    for (int i = 0; i < 4; i++) {
        clamped[i] = std::max(qreal(0.0), radii[i] * factor);
        hasAny = hasAny || clamped[i] > 0;
    }

    return hasAny ? clamped : QVector<qreal>();
}

// Starts a <rect> (or a <path>, for unevenly rounded corners) element and writes its geometry
void writeShapeStart(QXmlStreamWriter& writer, const QRectF& rect, const QVector<qreal>& rawRadii)
{
    const QVector<qreal> radii = clampRadiiToRect(rect, rawRadii);
    const bool isUniform = radii.isEmpty()
                           || (std::fabs(radii[0] - radii[1]) < 1e-4
                               && std::fabs(radii[0] - radii[2]) < 1e-4
                               && std::fabs(radii[0] - radii[3]) < 1e-4);

    if (isUniform) {
        writer.writeStartElement(SVG_NS, QStringLiteral("rect"));
        writer.writeAttribute(QStringLiteral("x"), num(rect.x()));
        writer.writeAttribute(QStringLiteral("y"), num(rect.y()));
        writer.writeAttribute(QStringLiteral("width"), num(rect.width()));
        writer.writeAttribute(QStringLiteral("height"), num(rect.height()));

        if (!radii.isEmpty() && radii[0] > 0) {
            writer.writeAttribute(QStringLiteral("rx"), num(radii[0]));
            writer.writeAttribute(QStringLiteral("ry"), num(radii[0]));
        }
    } else {
        const qreal x = rect.x();
        const qreal y = rect.y();
        const qreal w = rect.width();
        const qreal h = rect.height();
        const qreal tl = radii[0];
        const qreal tr = radii[1];
        const qreal br = radii[2];
        const qreal bl = radii[3];

        const QString path = QStringLiteral("M%1,%2 H%3 A%4,%4 0 0 1 %5,%6 V%7 A%8,%8 0 0 1 %9,%10 H%11 A%12,%12 0 0 1 %13,%14 V%15 A%16,%16 0 0 1 %1,%2 Z")
            .arg(num(x + tl), num(y), num(x + w - tr), num(tr), num(x + w), num(y + tr), num(y + h - br), num(br), num(x + w - br))
            .arg(num(y + h), num(x + bl), num(bl), num(x), num(y + h - bl), num(y + tl), num(tl));

        writer.writeStartElement(SVG_NS, QStringLiteral("path"));
        writer.writeAttribute(QStringLiteral("d"), path);
    }
}

void writeColor(QXmlStreamWriter& writer, const QString& attribute, const QColor& color)
{
    writer.writeAttribute(attribute, color.name(QColor::HexRgb));

    if (color.alpha() < 255) {
        writer.writeAttribute(attribute + QStringLiteral("-opacity"), num(color.alphaF(), 3));
    }
}

QString formatTransform(const qreal m[6])
{
    return QStringLiteral("matrix(%1 %2 %3 %4 %5 %6)")
        .arg(num(m[0], 4), num(m[1], 4), num(m[2], 4), num(m[3], 4), num(m[4], 2), num(m[5], 2));
}

// Collects the ancestor-to-self clip chain for an item (outermost clip first)
QVector<int> getClipChain(const int clipIndex, const QVector<ClipDef>& clips)
{
    QVector<int> chain;
    int current = clipIndex;

    while (current >= 0 && current < clips.size() && chain.size() < MAX_CLIP_DEPTH) {
        chain.append(current);
        current = clips[current].parent;
    }

    std::reverse(chain.begin(), chain.end());

    return chain;
}

void writeDashAttribute(QXmlStreamWriter& writer, const QString& dash, const qreal strokeWidth)
{
    if (dash == QStringLiteral("dashed")) {
        writer.writeAttribute(QStringLiteral("stroke-dasharray"), QStringLiteral("%1 %1").arg(num(strokeWidth * 3)));
    } else if (dash == QStringLiteral("dotted")) {
        writer.writeAttribute(QStringLiteral("stroke-dasharray"), QStringLiteral("%1 %1").arg(num(strokeWidth)));
    }
}

void writeItem(QXmlStreamWriter& writer,
               const Item& item,
               const QVector<ClipDef>& clips,
               const QVector<ImageResource>& images)
{
    const QVector<int> clipChain = getClipChain(item.clip, clips);

    // Ancestor clips live in document space, so they must wrap OUTSIDE item.transform
    // (and any multi-clip chain or image wrapper requires outer <g> elements).
    const bool inlineSingleClip = (clipChain.size() == 1) && !item.hasTransform && (item.type != ImageItem);
    int openGroups = 0;

    if (!inlineSingleClip) {
        for (const int c : clipChain) {
            writer.writeStartElement(SVG_NS, QStringLiteral("g"));
            writer.writeAttribute(QStringLiteral("clip-path"), QStringLiteral("url(#c%1)").arg(c));
            openGroups++;
        }
    }

    auto writeDirectCommon = [&]() {
        if (inlineSingleClip) {
            writer.writeAttribute(QStringLiteral("clip-path"), QStringLiteral("url(#c%1)").arg(clipChain[0]));
        }
        if (item.hasTransform) {
            writer.writeAttribute(QStringLiteral("transform"), formatTransform(item.transform));
        }
        if (item.opacity < 1) {
            writer.writeAttribute(QStringLiteral("opacity"), num(item.opacity, 3));
        }
        if (item.blurFilter >= 0) {
            writer.writeAttribute(QStringLiteral("filter"), QStringLiteral("url(#f%1)").arg(item.blurFilter));
        }
    };

    switch (item.type) {
        case RectItem:
            writeShapeStart(writer, item.rect, item.radii);
            if (item.gradient >= 0) {
                writer.writeAttribute(QStringLiteral("fill"), QStringLiteral("url(#g%1)").arg(item.gradient));
            } else {
                writeColor(writer, QStringLiteral("fill"), item.color);
            }
            writeDirectCommon();
            writer.writeEndElement();
            break;

        case BorderItem:
            writeShapeStart(writer, item.rect, item.radii);
            writer.writeAttribute(QStringLiteral("fill"), QStringLiteral("none"));
            writeColor(writer, QStringLiteral("stroke"), item.color);
            writer.writeAttribute(QStringLiteral("stroke-width"), num(item.strokeWidth));
            writeDashAttribute(writer, item.dash, item.strokeWidth);
            writeDirectCommon();
            writer.writeEndElement();
            break;

        case LineItem:
            writer.writeStartElement(SVG_NS, QStringLiteral("line"));
            writer.writeAttribute(QStringLiteral("x1"), num(item.x1));
            writer.writeAttribute(QStringLiteral("y1"), num(item.y1));
            writer.writeAttribute(QStringLiteral("x2"), num(item.x2));
            writer.writeAttribute(QStringLiteral("y2"), num(item.y2));
            writeColor(writer, QStringLiteral("stroke"), item.color);
            writer.writeAttribute(QStringLiteral("stroke-width"), num(item.strokeWidth));
            writeDashAttribute(writer, item.dash, item.strokeWidth);
            if (item.lineCap != QStringLiteral("butt")) {
                writer.writeAttribute(QStringLiteral("stroke-linecap"), item.lineCap);
            }
            writeDirectCommon();
            writer.writeEndElement();
            break;

        case PolygonItem: {
            writer.writeStartElement(SVG_NS, item.closed ? QStringLiteral("polygon") : QStringLiteral("polyline"));
            QStringList pairs;
            pairs.reserve(item.points.size() / 2);
            for (int i = 0; i + 1 < item.points.size(); i += 2) {
                pairs.append(num(item.points[i]) + QLatin1Char(',') + num(item.points[i + 1]));
            }
            writer.writeAttribute(QStringLiteral("points"), pairs.join(QLatin1Char(' ')));

            if (item.hasFill) {
                writeColor(writer, QStringLiteral("fill"), item.color);
            } else {
                writer.writeAttribute(QStringLiteral("fill"), QStringLiteral("none"));
            }

            if (item.hasStroke) {
                writeColor(writer, QStringLiteral("stroke"), item.strokeColor);
                writer.writeAttribute(QStringLiteral("stroke-width"), num(item.strokeWidth));
                if (item.lineCap != QStringLiteral("butt")) {
                    writer.writeAttribute(QStringLiteral("stroke-linecap"), item.lineCap);
                }
                if (item.lineJoin != QStringLiteral("miter")) {
                    writer.writeAttribute(QStringLiteral("stroke-linejoin"), item.lineJoin);
                }
            }

            writeDirectCommon();
            writer.writeEndElement();
            break;
        }

        case TextItem:
            writer.writeStartElement(SVG_NS, QStringLiteral("text"));
            writer.writeAttribute(QStringLiteral("x"), num(item.x));
            writer.writeAttribute(QStringLiteral("y"), num(item.y));
            writer.writeAttribute(QStringLiteral("font-family"), item.fontFamily);
            writer.writeAttribute(QStringLiteral("font-size"), num(item.fontSize));
            if (item.fontWeight != QStringLiteral("normal") && item.fontWeight != QStringLiteral("400")) {
                writer.writeAttribute(QStringLiteral("font-weight"), item.fontWeight);
            }
            if (item.fontStyle != QStringLiteral("normal")) {
                writer.writeAttribute(QStringLiteral("font-style"), item.fontStyle);
            }
            if (std::fabs(item.letterSpacing) >= 0.05) {
                writer.writeAttribute(QStringLiteral("letter-spacing"), num(item.letterSpacing));
            }
            writeColor(writer, QStringLiteral("fill"), item.color);
            if (item.width > 0) {
                // Makes the text occupy exactly as much room as it did on the page, even if rendered using a different font
                writer.writeAttribute(QStringLiteral("textLength"), num(item.width));
                writer.writeAttribute(QStringLiteral("lengthAdjust"), QStringLiteral("spacingAndGlyphs"));
            }
            if (!item.decoration.isEmpty()) {
                writer.writeAttribute(QStringLiteral("text-decoration"), item.decoration);
            }
            writer.writeAttribute(QStringLiteral("xml:space"), QStringLiteral("preserve"));
            writeDirectCommon();
            writer.writeCharacters(item.text);
            writer.writeEndElement();
            break;

        case ImageItem: {
            const ImageResource& img = images[item.imageIndex];
            const bool useSharedDef = (img.sharedUseCount >= 2)
                                      && (item.preserveAspectRatio == QStringLiteral("none"))
                                      && (img.width > 0 && img.height > 0);

            // Transform and opacity wrap the image (and its local rounded clip)
            if (item.hasTransform || item.opacity < 1) {
                writer.writeStartElement(SVG_NS, QStringLiteral("g"));
                if (item.hasTransform) {
                    writer.writeAttribute(QStringLiteral("transform"), formatTransform(item.transform));
                }
                if (item.opacity < 1) {
                    writer.writeAttribute(QStringLiteral("opacity"), num(item.opacity, 3));
                }
                openGroups++;
            }

            if (useSharedDef) {
                if (item.roundedClip >= 0) {
                    writer.writeStartElement(SVG_NS, QStringLiteral("g"));
                    writer.writeAttribute(QStringLiteral("clip-path"), QStringLiteral("url(#r%1)").arg(item.roundedClip));
                    openGroups++;
                }

                const qreal sx = item.rect.width() / img.width;
                const qreal sy = item.rect.height() / img.height;

                writer.writeStartElement(SVG_NS, QStringLiteral("use"));
                writer.writeAttribute(XLINK_NS, QStringLiteral("href"), QStringLiteral("#i%1").arg(item.imageIndex));
                writer.writeAttribute(QStringLiteral("transform"),
                                      QStringLiteral("translate(%1 %2) scale(%3 %4)")
                                          .arg(num(item.rect.x()), num(item.rect.y()), num(sx, 4), num(sy, 4)));
                writer.writeEndElement();
            } else {
                writer.writeStartElement(SVG_NS, QStringLiteral("image"));
                writer.writeAttribute(QStringLiteral("x"), num(item.rect.x()));
                writer.writeAttribute(QStringLiteral("y"), num(item.rect.y()));
                writer.writeAttribute(QStringLiteral("width"), num(item.rect.width()));
                writer.writeAttribute(QStringLiteral("height"), num(item.rect.height()));
                writer.writeAttribute(QStringLiteral("preserveAspectRatio"), item.preserveAspectRatio);
                if (item.roundedClip >= 0) {
                    writer.writeAttribute(QStringLiteral("clip-path"), QStringLiteral("url(#r%1)").arg(item.roundedClip));
                }
                writer.writeAttribute(XLINK_NS,
                                      QStringLiteral("href"),
                                      QStringLiteral("data:") + img.mimeType + QStringLiteral(";base64,") + QString::fromLatin1(img.data.toBase64()));
                writer.writeEndElement();
            }
            break;
        }
    }

    while (openGroups-- > 0) {
        writer.writeEndElement(); // g
    }
}

} // namespace

QByteArray SvgSnapshot::build(const QByteArray& json, const QColor& backdropColor, const qreal zoomFactor, QString* error)
{
    QJsonParseError parseError;
    const QJsonDocument document = QJsonDocument::fromJson(json, &parseError);
    const QJsonObject root = document.object();

    const int version = root.value(QStringLiteral("version")).toInt();
    qreal width = 0;
    qreal height = 0;

    if (parseError.error != QJsonParseError::NoError || !document.isObject()
        || (version != 1 && version != 2)
        || !readNumber(root.value(QStringLiteral("width")), &width) || width <= 0
        || !readNumber(root.value(QStringLiteral("height")), &height) || height <= 0) {
        if (error) {
            *error = QStringLiteral("Invalid page data");
        }

        return QByteArray();
    }

    // Clips (invalid ones become empty, to keep indices intact)
    QVector<ClipDef> clips;
    const QJsonArray clipsArray = root.value(QStringLiteral("clips")).toArray();
    clips.reserve(clipsArray.size());
    for (int i = 0; i < clipsArray.size(); i++) {
        clips.append(readClipDef(clipsArray[i], i));
    }

    // Shared images table (v2)
    QVector<ImageResource> images;
    const QJsonArray imagesArray = root.value(QStringLiteral("images")).toArray();
    images.reserve(imagesArray.size());
    for (const QJsonValue& value : imagesArray) {
        images.append(readImageResource(value));
    }

    // Shared gradients table (v2)
    QVector<GradientDef> gradients;
    const QJsonArray gradientsArray = root.value(QStringLiteral("gradients")).toArray();
    gradients.reserve(gradientsArray.size());
    for (const QJsonValue& value : gradientsArray) {
        gradients.append(readGradientDef(value));
    }

    // Items
    QVector<Item> items;
    QVector<qreal> blurFilters;
    int roundedClipCount = 0;
    const QJsonArray itemsArray = root.value(QStringLiteral("items")).toArray();
    items.reserve(itemsArray.size());

    for (const QJsonValue& value : itemsArray) {
        Item item;

        if (parseItem(value.toObject(), clips.size(), gradients, images, blurFilters, &item)) {
            if (item.type == ImageItem && !item.radii.isEmpty()) {
                item.roundedClip = roundedClipCount++;
            }

            items.append(item);
        }
    }

    bool hasSharedImages = false;
    for (const ImageResource& img : images) {
        if (img.valid && img.sharedUseCount >= 2 && img.width > 0 && img.height > 0) {
            hasSharedImages = true;
            break;
        }
    }

    bool hasValidGradients = false;
    for (const GradientDef& g : gradients) {
        if (g.valid) {
            hasValidGradients = true;
            break;
        }
    }

    const qreal zoom = (std::isfinite(zoomFactor) && zoomFactor > 0) ? zoomFactor : 1;

    QByteArray output;
    QXmlStreamWriter writer(&output);
    writer.setAutoFormatting(true);
    writer.setAutoFormattingIndent(0);

    writer.writeStartDocument();
    writer.writeDefaultNamespace(SVG_NS);
    writer.writeNamespace(XLINK_NS, QStringLiteral("xlink"));
    writer.writeStartElement(SVG_NS, QStringLiteral("svg"));
    writer.writeAttribute(QStringLiteral("version"), QStringLiteral("1.1"));
    writer.writeAttribute(QStringLiteral("width"), num(width * zoom));
    writer.writeAttribute(QStringLiteral("height"), num(height * zoom));
    writer.writeAttribute(QStringLiteral("viewBox"), QStringLiteral("0 0 %1 %2").arg(num(width), num(height)));

    // Definitions
    if (!clips.isEmpty() || roundedClipCount > 0 || hasSharedImages || hasValidGradients || !blurFilters.isEmpty()) {
        writer.writeStartElement(SVG_NS, QStringLiteral("defs"));

        for (int i = 0; i < clips.size(); i++) {
            writer.writeStartElement(SVG_NS, QStringLiteral("clipPath"));
            writer.writeAttribute(QStringLiteral("id"), QStringLiteral("c%1").arg(i));
            writeShapeStart(writer, clips[i].rect, clips[i].radii);
            writer.writeEndElement(); // rect or path
            writer.writeEndElement(); // clipPath
        }

        for (const Item& item : items) {
            if (item.roundedClip >= 0) {
                writer.writeStartElement(SVG_NS, QStringLiteral("clipPath"));
                writer.writeAttribute(QStringLiteral("id"), QStringLiteral("r%1").arg(item.roundedClip));
                writeShapeStart(writer, item.rect, item.radii);
                writer.writeEndElement(); // rect or path
                writer.writeEndElement(); // clipPath
            }
        }

        for (int i = 0; i < images.size(); i++) {
            const ImageResource& img = images[i];
            if (img.valid && img.sharedUseCount >= 2 && img.width > 0 && img.height > 0) {
                writer.writeStartElement(SVG_NS, QStringLiteral("image"));
                writer.writeAttribute(QStringLiteral("id"), QStringLiteral("i%1").arg(i));
                writer.writeAttribute(QStringLiteral("width"), num(img.width));
                writer.writeAttribute(QStringLiteral("height"), num(img.height));
                writer.writeAttribute(QStringLiteral("preserveAspectRatio"), QStringLiteral("none"));
                writer.writeAttribute(XLINK_NS,
                                      QStringLiteral("href"),
                                      QStringLiteral("data:") + img.mimeType + QStringLiteral(";base64,") + QString::fromLatin1(img.data.toBase64()));
                writer.writeEndElement(); // image
            }
        }

        for (int i = 0; i < gradients.size(); i++) {
            const GradientDef& g = gradients[i];
            if (!g.valid) {
                continue;
            }

            if (g.isRadial) {
                writer.writeStartElement(SVG_NS, QStringLiteral("radialGradient"));
                writer.writeAttribute(QStringLiteral("id"), QStringLiteral("g%1").arg(i));
                writer.writeAttribute(QStringLiteral("gradientUnits"), QStringLiteral("userSpaceOnUse"));
                writer.writeAttribute(QStringLiteral("cx"), num(g.cx));
                writer.writeAttribute(QStringLiteral("cy"), num(g.cy));
                writer.writeAttribute(QStringLiteral("r"), num(g.r));
            } else {
                writer.writeStartElement(SVG_NS, QStringLiteral("linearGradient"));
                writer.writeAttribute(QStringLiteral("id"), QStringLiteral("g%1").arg(i));
                writer.writeAttribute(QStringLiteral("gradientUnits"), QStringLiteral("userSpaceOnUse"));
                writer.writeAttribute(QStringLiteral("x1"), num(g.x1));
                writer.writeAttribute(QStringLiteral("y1"), num(g.y1));
                writer.writeAttribute(QStringLiteral("x2"), num(g.x2));
                writer.writeAttribute(QStringLiteral("y2"), num(g.y2));
            }

            for (const GradientStop& stop : g.stops) {
                writer.writeStartElement(SVG_NS, QStringLiteral("stop"));
                writer.writeAttribute(QStringLiteral("offset"), num(stop.offset * 100) + QLatin1Char('%'));
                writer.writeAttribute(QStringLiteral("stop-color"), stop.color.name(QColor::HexRgb));
                if (stop.color.alpha() < 255) {
                    writer.writeAttribute(QStringLiteral("stop-opacity"), num(stop.color.alphaF(), 3));
                }
                writer.writeEndElement(); // stop
            }

            writer.writeEndElement(); // linearGradient or radialGradient
        }

        for (int i = 0; i < blurFilters.size(); i++) {
            writer.writeStartElement(SVG_NS, QStringLiteral("filter"));
            writer.writeAttribute(QStringLiteral("id"), QStringLiteral("f%1").arg(i));
            writer.writeAttribute(QStringLiteral("x"), QStringLiteral("-200%"));
            writer.writeAttribute(QStringLiteral("y"), QStringLiteral("-200%"));
            writer.writeAttribute(QStringLiteral("width"), QStringLiteral("500%"));
            writer.writeAttribute(QStringLiteral("height"), QStringLiteral("500%"));
            writer.writeStartElement(SVG_NS, QStringLiteral("feGaussianBlur"));
            writer.writeAttribute(QStringLiteral("stdDeviation"), num(blurFilters[i]));
            writer.writeEndElement(); // feGaussianBlur
            writer.writeEndElement(); // filter
        }

        writer.writeEndElement(); // defs
    }

    // The color Liquid paints behind the web page (may be partially or fully transparent)
    if (backdropColor.isValid() && backdropColor.alpha() > 0) {
        writer.writeStartElement(SVG_NS, QStringLiteral("rect"));
        writer.writeAttribute(QStringLiteral("width"), num(width));
        writer.writeAttribute(QStringLiteral("height"), num(height));
        writeColor(writer, QStringLiteral("fill"), backdropColor);
        writer.writeEndElement();
    }

    for (const Item& item : items) {
        writeItem(writer, item, clips, images);
    }

    writer.writeEndElement(); // svg
    writer.writeEndDocument();

    if (writer.hasError()) {
        if (error) {
            *error = QStringLiteral("Unable to write SVG");
        }

        return QByteArray();
    }

    return output;
}
