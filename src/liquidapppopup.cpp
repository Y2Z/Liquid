#include <QDesktopServices>
#include <QHBoxLayout>
#include <QLabel>
#include <QMouseEvent>
#include <QSizeGrip>
#include <QTimer>
#include <QToolButton>
#include <QVBoxLayout>
#include <QWebEngineSettings>
#include <QWebEngineView>

#include "liquidapppopup.hpp"
#include "liquidappwindow.hpp"
#include "lqd.h"

LiquidAppPopupPage::LiquidAppPopupPage(LiquidAppWindow* liquidAppWindow, LiquidAppPopup* popup, const bool isTab)
    : QWebEnginePage(liquidAppWindow->page()->profile(), popup)
{
    this->liquidAppWindow = liquidAppWindow;
    this->popup = popup;
    this->isTab = isTab;

    // Same settings as the Liquid app's own page
    static const QWebEngineSettings::WebAttribute attributes[] = {
        QWebEngineSettings::JavascriptEnabled,
        QWebEngineSettings::JavascriptCanOpenWindows,
        QWebEngineSettings::LocalStorageEnabled,
        QWebEngineSettings::AutoLoadImages,
#if QT_VERSION >= QT_VERSION_CHECK(5, 10, 0)
        QWebEngineSettings::ShowScrollBars,
#endif
    };
    for (const QWebEngineSettings::WebAttribute attribute : attributes) {
        settings()->setAttribute(attribute, liquidAppWindow->page()->settings()->testAttribute(attribute));
    }
    setBackgroundColor(liquidAppWindow->page()->backgroundColor());

    connect(this, &QWebEnginePage::windowCloseRequested, popup, &QWidget::close);
}

bool LiquidAppPopupPage::acceptNavigationRequest(const QUrl& url, const QWebEnginePage::NavigationType type, const bool isMainFrame)
{
    // Frames get dealt with along with everything else the page loads (see LiquidAppRequests)
    if (!isMainFrame) {
        return true;
    }

    const bool isFirstNavigation = !hasNavigated;
    hasNavigated = true;

    if (!liquidAppWindow->isUrlAllowed(url)) {
        // Links to other websites go to the web browser, as they do from the Liquid app's own page
        if ((isFirstNavigation && isTab) || type == QWebEnginePage::NavigationTypeLinkClicked) {
            liquidAppWindow->recordRequest(url, "BROWSER");
            QDesktopServices::openUrl(url);
        } else {
            liquidAppWindow->recordRequest(url, "BLOCKED");
        }

        // A popup with nothing in it is of no use
        if (isFirstNavigation) {
            popup->close();
        }

        return false;
    }

    popup->reveal();

    return true;
}

QWebEnginePage* LiquidAppPopupPage::createWindow(QWebEnginePage::WebWindowType type)
{
    return liquidAppWindow->createPopup(type);
}

LiquidAppPopup::LiquidAppPopup(LiquidAppWindow* liquidAppWindow, const QWebEnginePage::WebWindowType type)
    : QFrame(liquidAppWindow)
{
    this->liquidAppWindow = liquidAppWindow;

    setObjectName(LQD_POPUP_OBJECT_NAME);
    setAttribute(Qt::WA_DeleteOnClose);
    // What makes the size grip resize the popup (rather than the Liquid app's window)
    setWindowFlags(Qt::SubWindow);
    setFrameShape(QFrame::Box);
    setMinimumSize(LQD_POPUP_MIN_WIDTH, LQD_POPUP_MIN_HEIGHT);
    hide();

    QVBoxLayout* layout = new QVBoxLayout(this);
    layout->setContentsMargins(1, 1, 1, 1);
    layout->setSpacing(0);

    // Title bar (it's what the popup gets moved around by)
    {
        titleBar = new QWidget(this);
        titleBar->setObjectName(LQD_POPUP_OBJECT_NAME "TitleBar");
        titleBar->setCursor(Qt::OpenHandCursor);
        titleBar->installEventFilter(this);

        QHBoxLayout* titleBarLayout = new QHBoxLayout(titleBar);
        titleBarLayout->setContentsMargins(8, 2, 2, 2);
        titleBarLayout->setSpacing(4);

        titleLabel = new QLabel(liquidAppWindow->windowTitle(), titleBar);
        titleLabel->setObjectName(LQD_POPUP_OBJECT_NAME "Title");
        titleLabel->setMinimumWidth(1);
        titleLabel->setAttribute(Qt::WA_TransparentForMouseEvents);
        titleBarLayout->addWidget(titleLabel, 1);

        QToolButton* closeButton = new QToolButton(titleBar);
        closeButton->setObjectName(LQD_POPUP_OBJECT_NAME "CloseButton");
        closeButton->setText(QString::fromUtf8("✕"));
        closeButton->setToolTip(tr("Close"));
        closeButton->setAutoRaise(true);
        closeButton->setCursor(Qt::PointingHandCursor);
        connect(closeButton, &QToolButton::clicked, this, &QWidget::close);
        titleBarLayout->addWidget(closeButton);

        layout->addWidget(titleBar);
    }

    // Page
    {
        const bool isTab = type == QWebEnginePage::WebBrowserTab
#if QT_VERSION >= QT_VERSION_CHECK(5, 7, 0)
                           || type == QWebEnginePage::WebBrowserBackgroundTab
#endif
                           ;

        webView = new QWebEngineView(this);
        webView->setPage(new LiquidAppPopupPage(liquidAppWindow, this, isTab));
        webView->setZoomFactor(liquidAppWindow->zoomFactor());
        layout->addWidget(webView, 1);

        connect(webView->page(), &QWebEnginePage::titleChanged, this, [this](const QString& title) {
            titleLabel->setText((title.isEmpty()) ? this->liquidAppWindow->windowTitle() : title);
        });

        // Size asked for by the page that opened it (e.g. window.open(url, name, "width=500,height=600")); where on the screen
        // it asked to be doesn't matter (it's shown within the Liquid app's window)
        connect(webView->page(), &QWebEnginePage::geometryChangeRequested, this, [this](const QRect& geometry) {
            if (!geometry.isEmpty()) {
                requestedSize = geometry.size();
                // Sizes asked for by pages are in CSS pixels (not counting the title bar), which the zoom level makes bigger
                resize(QSize(requestedSize * webView->zoomFactor()) + QSize(2, titleBar->sizeHint().height() + 2));
                keepWithinLiquidAppWindow();
            }
        });

        // The zoom level may get reset by navigating elsewhere
        connect(webView->page(), &QWebEnginePage::loadFinished, this, [this]() {
            webView->setZoomFactor(this->liquidAppWindow->zoomFactor());
        });

        // Pages opened with nothing to load into them get written into by the page that opened them, show those anyway
        revealTimer = new QTimer(this);
        revealTimer->setSingleShot(true);
        revealTimer->setInterval(LQD_POPUP_REVEAL_DELAY);
        connect(revealTimer, &QTimer::timeout, this, &LiquidAppPopup::reveal);
        if (!isTab) {
            revealTimer->start();
        }
    }

    // Resizing it, by its bottom right corner
    sizeGrip = new QSizeGrip(this);
    sizeGrip->resize(sizeGrip->sizeHint());

    // Default size, made to match the Liquid app's zoom level
    resize(QSize(QSize(LQD_POPUP_DEFAULT_WIDTH, LQD_POPUP_DEFAULT_HEIGHT) * webView->zoomFactor())
           + QSize(2, titleBar->sizeHint().height() + 2));
}

QWebEnginePage* LiquidAppPopup::page(void) const
{
    return webView->page();
}

void LiquidAppPopup::reveal(void)
{
    revealTimer->stop();

    if (isVisible()) {
        return;
    }

    // Centered within the Liquid app's window, and not bigger than it
    keepWithinLiquidAppWindow();
    QRect geometry(QPoint(), size());
    geometry.moveCenter(liquidAppWindow->rect().center());
    move(geometry.topLeft());
    keepWithinLiquidAppWindow();

    show();
    raise();
    webView->setFocus();
}

void LiquidAppPopup::setZoom(const qreal newZoomFactor)
{
    const qreal oldZoomFactor = webView->zoomFactor();
    if (qFuzzyCompare(oldZoomFactor, newZoomFactor) || oldZoomFactor <= 0) {
        return;
    }

    webView->setZoomFactor(newZoomFactor);

    const QSize chrome = size() - webView->size();
    resize(QSize(webView->size() * (newZoomFactor / oldZoomFactor)) + chrome);
    keepWithinLiquidAppWindow();
}

void LiquidAppPopup::keepWithinLiquidAppWindow(void)
{
    if (isKeepingWithin) {
        return;
    }
    isKeepingWithin = true;

    const QRect area = liquidAppWindow->rect();

    const QSize boundedSize = size().boundedTo(area.size()).expandedTo(minimumSize().boundedTo(area.size()));
    if (boundedSize != size()) {
        resize(boundedSize);
    }

    const QPoint boundedPosition(qBound(0, x(), qMax(0, area.width() - width())),
                                 qBound(0, y(), qMax(0, area.height() - height())));
    if (boundedPosition != pos()) {
        move(boundedPosition);
    }

    isKeepingWithin = false;
}

bool LiquidAppPopup::eventFilter(QObject* watched, QEvent* event)
{
    if (watched == titleBar) {
        switch (event->type()) {
            case QEvent::MouseButtonPress: {
                const QMouseEvent* mouseEvent = static_cast<QMouseEvent*>(event);
                raise();
                if (mouseEvent->button() == Qt::LeftButton) {
                    isDragging = true;
                    dragOffset = mapFromGlobal(mouseEvent->globalPos());
                    titleBar->setCursor(Qt::ClosedHandCursor);
                }
                return true;
            }

            case QEvent::MouseMove:
                if (isDragging) {
                    const QMouseEvent* mouseEvent = static_cast<QMouseEvent*>(event);
                    move(liquidAppWindow->mapFromGlobal(mouseEvent->globalPos()) - dragOffset);
                    keepWithinLiquidAppWindow();
                    return true;
                }
                break;

            case QEvent::MouseButtonRelease:
                if (isDragging) {
                    isDragging = false;
                    titleBar->setCursor(Qt::OpenHandCursor);
                    return true;
                }
                break;

            case QEvent::MouseButtonDblClick:
                return true;

            default:
                break;
        }
    }

    return QFrame::eventFilter(watched, event);
}

void LiquidAppPopup::resizeEvent(QResizeEvent* event)
{
    QFrame::resizeEvent(event);

    sizeGrip->move(width() - sizeGrip->width() - 1, height() - sizeGrip->height() - 1);
    sizeGrip->raise();

    keepWithinLiquidAppWindow();
}

void LiquidAppPopup::moveEvent(QMoveEvent* event)
{
    QFrame::moveEvent(event);

    keepWithinLiquidAppWindow();
}
