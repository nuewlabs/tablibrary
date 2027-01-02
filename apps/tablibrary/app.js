// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

// Dashboard entry point: wires every feature, then loads the library and applies the startup URL.

import {
  applyPlatformCopy,
  initBrowserProfiles,
} from "./ui/browser-profiles.js";
import { initConnectAi } from "./ui/connect-ai.js";
import { initCategoryDialogs } from "./ui/category-dialogs.js";
import { initData, load, syncWorkspaceSelection } from "./ui/data.js";
import { report } from "./ui/dom.js";
import { initHistory, openHistoryDialog } from "./ui/history.js";
import { iconSvg, moreVerticalIcon } from "./ui/icons.js";
import { findSavedPage, initImport, prepareImport } from "./ui/import.js";
import { initMenus } from "./ui/menus.js";
import { initNotesUi } from "./ui/notes-ui.js";
import {
  EXTENSION_KEY,
  initOpening,
  openConnection,
  requestChromeTabs,
  savedExtensionId,
} from "./ui/opening.js";
import { initOrdering } from "./ui/ordering.js";
import {
  initOrganize,
  openOrganizeDialog,
  openOrganizeRun,
} from "./ui/organize.js";
import { initOrganizeReview } from "./ui/organize-review.js";
import { initOrganizeRuns } from "./ui/organize-runs.js";
import { initPageEditor, openEditor } from "./ui/page-editor.js";
import { initPagePane, openPageDetails, PAGE_PANELS } from "./ui/page-pane.js";
import { initRender, render } from "./ui/render.js";
import {
  handlingPopstate,
  initRouting,
  parseRoute,
  setStartupUrlSyncDeferred,
  syncUrl,
} from "./ui/routing.js";
import { hasAnyActiveSearch, promoteQueryTokens } from "./ui/search.js";
import { initSecureNotes } from "./ui/secure-notes.js";
import { initSharedCategories } from "./ui/shared-categories.js";
import { initSimilarNames } from "./ui/similar-names.js";
import { $, initState, MOD_KEY, state } from "./ui/state.js";
import { initPasswordHistory } from "./ui/password-history.js";
import { initVaultBackup } from "./ui/vault-backup.js";
import { initAgentSignInLog } from "./ui/agent-sign-in-log.js";
import { initVaultLink } from "./ui/vault-link.js";
import { initLoginPane } from "./ui/login-pane.js";
import { initLoginsView, useLoginsScreen } from "./ui/logins-view.js";
import { initVaultDeleted } from "./ui/vault-deleted.js";
import { initVaultDialogs } from "./ui/vault-dialogs.js";
import { initVaultHealth } from "./ui/vault-health.js";
import { initVaultImport } from "./ui/vault-import.js";
import { initVaultExport } from "./ui/vault-export.js";
import { initEmergencyKit } from "./ui/vault-emergency-kit.js";
import { initVaultUi } from "./ui/vault-ui.js";
import { initWorkspaceDialogs } from "./ui/workspace-dialogs.js";
import { defaultTargetWorkspaceId } from "./ui/workspaces.js";

initState();
initRender();
initMenus();
initRouting();
initData();
initPageEditor();
initVaultUi();
initSecureNotes();
initPagePane();
initVaultDialogs();
initPasswordHistory();
initVaultBackup();
initVaultDeleted();
initVaultLink();
initLoginsView();
initLoginPane();
initAgentSignInLog();
initVaultHealth();
initVaultImport();
initVaultExport();
initEmergencyKit();
initNotesUi();
initCategoryDialogs();
initSharedCategories();
initSimilarNames();
initOrdering();
initImport();
initBrowserProfiles();
initOpening();
initWorkspaceDialogs();
initOrganize();
initOrganizeReview();
initConnectAi();
initOrganizeRuns();
initHistory();

$("dismiss-error").addEventListener("click", () => {
  $("error-banner").hidden = true;
});

$("reload-library").addEventListener("click", () => load().catch(report));

for (const button of document.querySelectorAll("[data-close]")) {
  button.addEventListener("click", () => $(button.dataset.close).close());
}

for (const dialog of document.querySelectorAll("dialog")) {
  dialog.addEventListener("close", () => {
    if (
      !handlingPopstate &&
      (dialog.id === "organize-dialog" || dialog.id === "history-dialog")
    ) {
      syncUrl({ pushHistory: false });
    }
  });
}

try {
  const startupUrl = new URL(location.href);
  const initialRoute = parseRoute(startupUrl.pathname);
  const initialQuery = startupUrl.searchParams.get("q");
  const initialImport = startupUrl.searchParams.get("import");
  const initialExt = startupUrl.searchParams.get("ext");
  const initialAdd = startupUrl.searchParams.get("add");
  const initialAddUrl = startupUrl.searchParams.get("url");
  const initialAddTitle = startupUrl.searchParams.get("title");
  const initialReviewPlan = startupUrl.searchParams.get("reviewPlan");
  const initialPane = startupUrl.searchParams.get("pane");
  let stripped = false;
  for (
    const key of [
      "import",
      "ext",
      "add",
      "url",
      "title",
      "reviewPlan",
      "pane",
    ]
  ) {
    if (startupUrl.searchParams.has(key)) {
      startupUrl.searchParams.delete(key);
      stripped = true;
    }
  }
  if (stripped) {
    history.replaceState(
      null,
      "",
      startupUrl.pathname + startupUrl.search + startupUrl.hash,
    );
  }
  if (initialRoute.view === "logins") {
    useLoginsScreen(initialRoute.loginFilter);
  } else if (initialQuery) {
    $("q").value = state.query = initialQuery;
  }
  setStartupUrlSyncDeferred(Boolean(
    initialRoute.view !== "workspace" || initialReviewPlan,
  ));
  $("search-kbd").textContent = `${MOD_KEY}/`;
  applyPlatformCopy();
  $("order-menu-btn").replaceChildren(iconSvg("order"));
  $("status-menu-btn").replaceChildren(moreVerticalIcon());
  await load();
  if (state.query) {
    if (promoteQueryTokens().libAdded) {
      syncWorkspaceSelection({ pushHistory: false });
    }
  }
  if (hasAnyActiveSearch()) {
    render();
  }
  setStartupUrlSyncDeferred(false);
  if (initialImport === "chrome") {
    syncUrl({ pushHistory: false });
    const targetId = initialExt && /^[a-p]{32}$/.test(initialExt)
      ? initialExt
      : savedExtensionId();
    if (initialExt && /^[a-p]{32}$/.test(initialExt)) {
      try {
        localStorage.setItem(EXTENSION_KEY, initialExt);
      } catch (error) {
        console.error(error);
      }
    }
    try {
      prepareImport(await requestChromeTabs(targetId));
    } catch (error) {
      console.error(error);
      openConnection(error.message);
    }
  } else if (initialAdd === "1" && initialAddUrl) {
    syncUrl({ pushHistory: false });
    const prefill = { url: initialAddUrl, title: initialAddTitle || "" };
    const savedPage = findSavedPage(defaultTargetWorkspaceId(), initialAddUrl);
    if (savedPage && PAGE_PANELS.includes(initialPane)) {
      openPageDetails(savedPage, { panel: initialPane });
    } else {
      openEditor(savedPage, prefill);
    }
  } else if (initialRoute.view === "history") {
    await openHistoryDialog({ pushHistory: false });
  } else if (initialRoute.view === "organize") {
    await openOrganizeDialog({ pushHistory: false });
  } else if (initialRoute.runId || initialReviewPlan) {
    await openOrganizeRun(initialRoute.runId || initialReviewPlan, {
      pushHistory: false,
    }).catch(report);
  } else {
    syncUrl({ pushHistory: false });
  }
} catch (error) {
  setStartupUrlSyncDeferred(false);
  console.error(error);
  $("status").textContent =
    `Could not load the library (${error.message}). Is the server running?`;
}
