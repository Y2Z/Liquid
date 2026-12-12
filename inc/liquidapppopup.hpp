#pragma once

#include <QFrame>
#include <QPoint>
#include <QRect>
#include <QWebEnginePage>

class LiquidAppWindow;
class LiquidAppPopup;
class QLabel;
class QSizeGrip;
class QTimer;
class QWebEngineView;

// Page of a popup: goes by the same rules as the Liquid app's own page (where it's allowed to go, what gets sent to the web browser)
class LiquidAppPopupPage : public QWebEnginePage
{
public:
    LiquidAppPopupPage(LiquidAppWindow* liquidAppWindow, LiquidAppPopup* popup, const bool isTab);

protected:
    bool acceptNavigationRequest(const QUrl& url, const QWebEnginePage::NavigationType type, const bool isMainFrame) override;
    // Popups may open popups of their own (they belong to the Liquid app all the same)
    QWebEnginePage* createWindow(QWebEnginePage::WebWindowType type) override;

private:
    LiquidAppWindow* liquidAppWindow;
    LiquidAppPopup* popup;
    // Links meant to open in new tabs (rather than in popup windows) go to the web browser if they lead elsewhere
    bool isTab;
    bool hasNavigated = false;
};

// Window opened by the Liquid app's pages (e.g. for signing in), shown within the Liquid app's window (it's part of it,
// so there's nothing more in the taskbar, and it can't get lost behind anything): it has a title bar and a close button
// of its own, can be moved around and resized within the Liquid app's window, and is zoomed the same way the Liquid app is
class LiquidAppPopup : public QFrame
{
public:
    LiquidAppPopup(LiquidAppWindow* liquidAppWindow, const QWebEnginePage::WebWindowType type);

    QWebEnginePage* page(void) const;

    // Shown once there's something to show in it (or once it's clear that nothing is going to get loaded into it)
    void reveal(void);

    // Keeps its page the same size (in CSS pixels)
    void setZoom(const qreal zoomFactor);

    // Stays within the Liquid app's window (e.g. once it's been resized)
    void keepWithinLiquidAppWindow(void);

protected:
    bool eventFilter(QObject* watched, QEvent* event) override;
    void resizeEvent(QResizeEvent* event) override;
    void moveEvent(QMoveEvent* event) override;

private:
    LiquidAppWindow* liquidAppWindow;
    QWidget* titleBar;
    QLabel* titleLabel;
    QWebEngineView* webView;
    QSizeGrip* sizeGrip;
    QSize requestedSize;
    QTimer* revealTimer;
    QPoint dragOffset;
    bool isDragging = false;
    bool isKeepingWithin = false;
};
