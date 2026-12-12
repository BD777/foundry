import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { App } from "./App";
import { AccountsGate } from "./app/accounts-gate";
import { startIdlePreload } from "./app/idle-preload";
import { preloadPage } from "./app/lazy-pages";
import { watchStaleChunks } from "./app/stale-chunk";
import { ErrorBoundary } from "./components/ui/error-boundary";
import { i18n, i18nReady } from "./i18n";
import { parseAppRoute } from "./lib/routes";
import "./styles.css";

// The page the address names starts loading with the shell, not after it.
watchStaleChunks();
void preloadPage(parseAppRoute(window.location.pathname).view);

// The interface renders once its language is loaded, so no English shows first.
void i18nReady.then(() => {
  createRoot(document.getElementById("root") as HTMLElement).render(
    <StrictMode>
      <I18nextProvider i18n={i18n}>
        <ErrorBoundary
          // i18n-ignore: product name
          label="Foundry"
          retryLabel={i18n.t("shell:notices.reloadApp")}
        >
          <AccountsGate>
            <App />
          </AccountsGate>
        </ErrorBoundary>
      </I18nextProvider>
    </StrictMode>,
  );
  // The other pages load in the background once the first screen is up.
  void startIdlePreload();
});
