#pragma once

#include <QAction>
#include <QCloseEvent>
#include <QCoreApplication>
#include <QImage>
#include <QMenu>
#include <QPointer>
#include <QNetworkProxy>
#include <QSettings>
#include <QShortcut>
#include <QTimer>
#include <QWebEngineView>
#include <QWebEngineFullScreenRequest>

#include "liquidappwebpage.hpp"

class LiquidAppCookieJar;
class QLocalSocket;
class LiquidAppFind;
class LiquidAppIcon;
class LiquidAppIconFetcher;
class LiquidAppLocalStorage;
class LiquidAppPopup;
class LiquidAppRequests;
class LiquidAppWebPage;
class SnapshotFlashOverlay;
class QPainter;

class LiquidAppWindow : public QWebEngineView
{
    Q_OBJECT

public:
    explicit LiquidAppWindow(const QString* name);
    ~LiquidAppWindow(void);

    void setForgiveNextPageLoadError(const bool ok);

    QSettings* liquidAppConfig;

public slots:
    void certificateError(void);
    void exitFullScreenMode(void);
    void hardReload(void);
    void loadFinished(bool ok);
    void loadStarted(void);
    void reloadLiquidAppConfig(void);
    void setBackground(const QColor& color);
    void setAdditionalCss(const QString& css);
    void setFrameless(const bool frameless);
    // "light", "dark", or anything else for the system's; applies right away (to web pages and Liquid's own windows)
    void setColorScheme(const QString& colorScheme);
    // Keeps sending session storage of the page that's currently shown over the connection, until it closes
    void watchSessionStorage(QLocalSocket* connection);
    void removeSessionStorageItems(const QString& origin, const QStringList& keys);
    // Keeps sending what the Liquid app's pages request (and where to) over the connection, until it closes
    void watchRequests(QLocalSocket* connection);
    // Navigation that Liquid didn't let happen (or sent to the web browser), see LiquidAppRequests::record()
    void recordRequest(const QUrl& url, const QString& method);
    // Whether the Liquid app is allowed to load things from where the URL points to
    bool isUrlAllowed(const QUrl& url);
    // A popup window's page (or nothing, if the Liquid app isn't allowed to open popups)
    QWebEnginePage* createPopup(const QWebEnginePage::WebWindowType type);
    void setScrollBarsHidden(const bool hidden);
    void onIconChanged(QIcon icon);
    void stopLoadingOrExitFullScreenMode(void);
    void takeSnapshotSlot(void);
    void takeSnapshotFullPageSlot(void);
    void takeVectorSnapshot(void);
    void toggleFullScreenMode(void);
    void toggleWindowGeometryLock(void);
    void updateWindowTitle(const QString title);
    void zoomIn(const bool fine);
    void zoomOut(const bool fine);
    void zoomReset(void);

protected:
    void attemptToSetZoomFactorTo(const qreal desiredZoomFactor);
    void closeEvent(QCloseEvent* event) override;
    bool eventFilter(QObject* watched, QEvent* event) override;
    bool handleWheelEvent(QWheelEvent* event);
    void moveEvent(QMoveEvent* event) override;
    void resizeEvent(QResizeEvent* event) override;
    void contextMenuEvent(QContextMenuEvent* event) override;

private:
    void takeSnapshot(const bool fullPage);
    void rememberGeometry(void);
    static bool isPositionManagedByWindowSystem(void);
    QImage captureFullPage(void);
    void renderSnapshot(QPainter* painter);
    void flash(void);
    static QString getSnapshotsDirPath(void);
    static bool isUserInputEvent(const QEvent::Type eventType);
    static bool isEscapeKeyEvent(QEvent* event);
    QVariant runJavaScriptSync(const QString& js, const int timeoutMs = 5000);
    void waitForNextFrame(void);
    bool waitForDocumentToFinishLoading(void);
    bool hideScrollBarsForSnapshot(void);
    void restoreScrollBarsAfterSnapshot(const bool hadScrollBarsShown);
    void applyIcon(void);
    void editSettings(void);
    void maybeFetchIcon(void);
    void useFetchedIcon(const LiquidAppIcon& icon);
    bool isShowingOwnWebsite(void);

    QString liquidAppName;

    QString liquidAppWindowTitle;

    // The icon provided by the page that's currently shown (used only until the Liquid app has an icon of its own)
    QIcon pageIcon;
    // Fetching the website's icon happens once per run, and only if the Liquid app doesn't have one yet
    LiquidAppIconFetcher* iconFetcher = Q_NULLPTR;

    // Remembers what websites keep in local storage (if allowed to)
    LiquidAppLocalStorage* liquidAppLocalStorage = Q_NULLPTR;

    // Keeps track of where the Liquid app's pages make requests to (for settings to show)
    LiquidAppRequests* liquidAppRequests = Q_NULLPTR;

    // Popups the Liquid app's pages have opened (shown within its window)
    QList<QPointer<LiquidAppPopup>> popups;

    // Web pages can only be told which color scheme to use upon start: switching it while running is done by emulating it
    // through a hidden DevTools frontend (in-process, nothing gets exposed), kept only while it differs from the initial one
    bool isDarkUponStart = false;
    QWebEnginePage* colorSchemeDevToolsPage = Q_NULLPTR;
    bool isEmulatingDark = false;
    void sendColorSchemeEmulation(void);
    QList<QPointer<QLocalSocket>> sessionStorageWatchers;
    void sendSessionStorage(QLocalSocket* connection);

    // Keeps cookies in the Liquid app's file
    LiquidAppCookieJar* liquidAppCookieJar = Q_NULLPTR;
    bool iconFetchAttempted = false;

    // Find in page (also opens upon typing while nothing that takes text is focused)
    LiquidAppFind* find = Q_NULLPTR;
    QString typedText;
    QTimer* typeToFindTimer = Q_NULLPTR;
    void onTypedOutsideOfInputs(QKeyEvent* event);

    // Settings dialog, while it's open
    QPointer<QDialog> settingsDialog;

    LiquidAppWebPage* liquidAppWebPage = Q_NULLPTR;
    QWebEngineProfile* liquidAppWebProfile = Q_NULLPTR;
    QWebEngineSettings* liquidAppWebSettings = Q_NULLPTR;
    QString defaultHttpUserAgent;
    QRect rememberedGeometry; // Window geometry while in normal state (neither maximized nor full-screen)
    QTimer* rememberGeometryTimer = Q_NULLPTR;
    QList<qreal> zoomFactors;

    bool liquidAppWindowTitleIsReadOnly = false;
    bool forgiveNextPageLoadError = false;
    bool pageHasCertificateError = false;
    bool pageHasError = false;
    bool pageIsLoading = false;
    bool windowGeometryIsLocked = false;
    bool isTakingSnapshot = false;
    bool snapshotCancelled = false;

    QNetworkProxy* proxy = Q_NULLPTR;

    // Keyboard shortcuts' actions
    QAction* backAction;
    QAction* backAction2;
    QAction* forwardAction;
    QAction* hardReloadAction;
    QAction* muteAudioAction;
    QAction* quitAction;
    QAction* quitAction2;
    QAction* reloadAction;
    QAction* reloadAction2;
    QAction* savePageAction;
    QAction* editSettingsAction;
    QAction* findAction;
    QAction* stopLoadingOrExitFullScreenModeAction;
    QAction* takeSnapshotAction;
    QAction* takeSnapshotFullPageAction;
    QAction* takeSnapshotVectorAction;
    QAction* toggleFullScreenModeAction;
    QAction* toggleFullScreenModeAction2;
    QAction* toggleGeometryLockAction;
    QAction* zoomInAction;
    QAction* zoomOutAction;
    QAction* zoomInFineAction;
    QAction* zoomOutFineAction;
    QAction* zoomResetAction;
    QAction* zoomResetAltAction;

    // Context menu and its actions
    QMenu* contextMenu;
    QAction* contextMenuCopyUrlAction;

    // Camera flash effect for snapshots
    SnapshotFlashOverlay* snapshotFlashOverlay = Q_NULLPTR;

    void bindKeyboardShortcuts(void);
    void loadLiquidAppConfig(void);
    void saveLiquidAppConfig(void);
    void applyAllowedDomains(void);
    void applyBackgroundColor(void);
    void recreateNativeWindow(void);
    void applyWebSettings(void);
    void applyAdditionalCssAndJs(void);
    static QString getAdditionalCssScript(const QString& css);
    void setupContextMenu(void);
};
