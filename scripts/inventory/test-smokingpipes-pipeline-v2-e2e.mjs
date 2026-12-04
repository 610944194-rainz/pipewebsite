import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  acquireOwnerTokenLock,
  cleanupRetention,
  createCycle,
  cyclePaths,
  loadOrCreateCycle,
  readCycle,
  readJson,
  releaseOwnerTokenLock,
  resolveActiveSmokingpipesCycle,
  transitionCycle,
  writeCycle,
  writeJsonAtomic,
} from "./smokingpipes-cycle-store-v2.mjs";
import {
  runSmokingpipesCollectOnlyV2,
  collectionSummary,
  diffSafetyReason,
  listIntegrityReason,
  retainedListDiffApprovalReason,
  SMOKINGPIPES_V2_DETAIL_PACING,
  SMOKINGPIPES_V2_LIST_MAX_PAGES,
  trustedListReason,
} from "./smokingpipes-collect-only-v2.mjs";
import {
  buildSmokingpipesReleaseBundleV2,
  GIT_JSON_MAX_BUFFER_BYTES,
  readJsonAtGitRef,
} from "./smokingpipes-build-release-bundle-v2.mjs";
import {
  validateSmokingpipesReleaseBundleV2,
} from "./validate-smokingpipes-release-bundle-v2.mjs";
import {
  runSmokingpipesAutoPublishV2,
  parseSmokingpipesPublisherResult,
  buildSmokingpipesV2Notification,
  smokingpipesV2ExitCode,
} from "./smokingpipes-auto-publish-v2.mjs";
import {
  createProgressiveDailyState,
} from "./smokingpipes-progressive-state-v1.mjs";
import {
  buildInventoryDiff,
} from "./smokingpipes-diff-inventory-v1.mjs";
import {
  ingestProgressiveListSnapshot,
} from "./smokingpipes-progressive-daily-v1.mjs";
import {
  SP_CHROME_V2_PROFILE_NAME,
  buildSmokingpipesBrowserDescriptor,
} from "../lib/smokingpipes-browser-profile-v1.mjs";

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const powershellExecutable = process.platform === "win32" ? "powershell.exe" : "pwsh";

async function readWorkspaceJson(relativeFile) {
  return JSON.parse(await fs.promises.readFile(path.join(workspaceRoot, relativeFile), "utf8"));
}

function git(directory, arguments_) {
  return execFileSync("git", ["-C", directory, ...arguments_], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function writeText(root, relativePath, contents) {
  const target = path.join(root, relativePath);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await fs.promises.writeFile(target, contents, "utf8");
}

function runPublisher(arguments_, { env = {}, cwd = workspaceRoot } = {}) {
  return spawnSync(powershellExecutable, [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    path.join(workspaceRoot, "scripts", "inventory", "publish-smokingpipes-release-bundle-v2.ps1"),
    ...arguments_,
  ], { encoding: "utf8", windowsHide: true, cwd, env: { ...process.env, ...env } });
}

async function createFetchRetryGitShim(root, failures) {
  const shimRoot = path.join(root, "git-fetch-retry-shim");
  const countPath = path.join(root, "fetch-attempts.txt");
  const gitLookup = process.platform === "win32" ? "where" : "which";
  const gitExecutable = execFileSync(gitLookup, ["git"], { encoding: "utf8" })
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find(Boolean);
  assert.ok(gitExecutable, "git executable is required for the fetch retry fixture");
  await fs.promises.mkdir(shimRoot, { recursive: true });
  if (process.platform === "win32") {
    await fs.promises.writeFile(path.join(shimRoot, "git.cmd"), [
      "@echo off",
      "setlocal EnableExtensions EnableDelayedExpansion",
      "set /a attempt=0",
      "if exist \"%SMOKINGPIPES_TEST_FETCH_COUNTER%\" set /p attempt=<\"%SMOKINGPIPES_TEST_FETCH_COUNTER%\"",
      "if /I \"%~3 %~4\"==\"fetch origin\" (",
      "  set /a attempt+=1",
      "  >\"%SMOKINGPIPES_TEST_FETCH_COUNTER%\" echo !attempt!",
      `  if !attempt! LEQ ${failures} (`,
      "    >&2 echo fixture fetch failure !attempt!",
      "    exit /b 128",
      "  )",
      ")",
      `\"${gitExecutable}\" %*`,
      "exit /b %errorlevel%",
      "",
    ].join("\r\n"));
  } else {
    const shimPath = path.join(shimRoot, "git");
    await fs.promises.writeFile(shimPath, [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "attempt=0",
      "if [ -f \"$SMOKINGPIPES_TEST_FETCH_COUNTER\" ]; then attempt=$(cat \"$SMOKINGPIPES_TEST_FETCH_COUNTER\"); fi",
      "if [ \"${3:-} ${4:-}\" = \"fetch origin\" ]; then",
      "  attempt=$((attempt + 1))",
      "  printf \"%s\\n\" \"$attempt\" > \"$SMOKINGPIPES_TEST_FETCH_COUNTER\"",
      "  if [ \"$attempt\" -le " + failures + " ]; then",
      "    echo \"fixture fetch failure $attempt\" >&2",
      "    exit 128",
      "  fi",
      "fi",
      "exec " + JSON.stringify(gitExecutable) + " \"$@\"",
      "",
    ].join("\n"), { mode: 0o755 });
  }
  return { shimRoot, countPath };
}

function lastJson(stdout) {
  return parseSmokingpipesPublisherResult(`ordinary log\n${stdout}`);
}

function trustedSnapshot(products, { summary = {}, pages = null, config = null } = {}) {
  const anchoredProducts = products.some((product) => product.sourceProductId === "109736")
    ? products
    : [trustedExistingListItem(), ...products];
  return {
    version: "smokingpipes-current-list-dry-run-v1",
    source: "smokingpipes",
    ...(pages ? { pages } : {}),
    ...(config ? { config } : {}),
    products: anchoredProducts,
    summary: {
      expectedPages: 2,
      effectiveScannedPages: 2,
      detectedTotalPages: 2,
      detectionConfidence: "high",
      fullExpectedRangeScanned: true,
      failedPages: [],
      captchaDetected: false,
      verificationDetected: false,
      ...summary,
    },
  };
}

function listItem(id, brand = "Test Brand") {
  return {
    source: "smokingpipes",
    sourceProductId: id,
    sourceUrl: "https://example.test/moreinfo.cfm?product_id=" + id,
    title: "Fixture Pipe " + id,
    rawTitle: "Fixture Pipe " + id,
    brand,
    price: "$120.00",
    image: "https://example.test/" + id + ".jpg",
    mainImage: "https://example.test/" + id + ".jpg",
    listPage: 1,
    listPosition: Number(id),
  };
}

function trustedExistingListItem() {
  return {
    source: "smokingpipes",
    sourceProductId: "109736",
    sourceUrl: "https://www.smokingpipes.com/pipes/new/Missourimeerschaum/moreinfo.cfm?product_id=109736",
    title: "Missouri Pride Straight (6mm) Tobacco Pipe",
    rawTitle: "Missouri Pride Straight (6mm) Tobacco Pipe",
    brand: "Missouri Meerschaum",
    price: "$8.63",
    image: "https://c647068.ssl.cf2.rackcdn.com/products/002-543-0001.jpg",
    mainImage: "https://c647068.ssl.cf2.rackcdn.com/products/002-543-0001.jpg",
    listPage: 1,
    listPosition: 1,
  };
}

async function transitionToReady({ stateRoot, cycleId }) {
  let cycle = await readCycle(stateRoot, cycleId);
  cycle = await transitionCycle({ stateRoot, cycle, phase: "collecting", reason: "fixture" });
  return transitionCycle({ stateRoot, cycle, phase: "ready", reason: "fixture" });
}

async function main() {
  const temporaryRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "smokingpipes-v2-e2e-"));
  const runtimeRoot = path.join(temporaryRoot, "runtime");
  const stateRoot = path.join(temporaryRoot, "state");
  try {
    const linuxRuntimeRoot = path.join(temporaryRoot, "linux-smokingpipes-runtime");
    const dedicatedBrowser = buildSmokingpipesBrowserDescriptor({
      browserChannel: "chrome",
      browserProfile: SP_CHROME_V2_PROFILE_NAME,
      localAppData: path.join(temporaryRoot, "local-app-data"),
      smokingpipesRuntimeDir: linuxRuntimeRoot,
    });
    const expectedProfileDir = process.platform === "win32"
      ? path.join(temporaryRoot, "local-app-data", "YandouBuy", "chrome-profile-sp-v2")
      : path.join(linuxRuntimeRoot, "chrome-profile");
    assert.equal(dedicatedBrowser.profileDir, expectedProfileDir);
    assert.equal(dedicatedBrowser.persistentContext, true);
    assert.equal(dedicatedBrowser.headless, false);
    assert.equal(/Google[\\/]Chrome[\\/]User Data/i.test(dedicatedBrowser.profileDir), false);
    const v2CollectorSource = await fs.promises.readFile(
      path.join(workspaceRoot, "scripts", "inventory", "smokingpipes-collect-only-v2.mjs"),
      "utf8"
    );
    assert.match(v2CollectorSource, /browserProfile: "sp-chrome-v2"/);
    assert.match(v2CollectorSource, /allowManualVerification: true/);
    assert.match(v2CollectorSource, /Math\.min\(50, Math\.max\(1, Number\(detailLimit\) \|\| 50\)\)/);
    assert.match(v2CollectorSource, /allowLegacyDuplicateSnapshotOverride: false/);
    assert.equal(v2CollectorSource.includes("smokingpipes-progressive-runner-v1.mjs"), false);
    const v2DetailEnricherSource = await fs.promises.readFile(
      path.join(workspaceRoot, "scripts", "inventory", "smokingpipes-detail-enricher-v2.mjs"),
      "utf8"
    );
    assert.equal(v2DetailEnricherSource.includes("smokingpipes-progressive-runner-v1.mjs"), false);
    const template = structuredClone(
      (await readWorkspaceJson("data/products/smokingpipes-products.json"))[0]
    );
    template.inventoryStatus = "available";
    await writeJsonAtomic(
      path.join(runtimeRoot, "data", "products", "smokingpipes-products.json"),
      [
        template,
        ...Array.from({ length: 500 }, (_, index) => ({
          ...structuredClone(template),
          id: `smokingpipes-sold-${index}`,
          sourceProductId: `sold-${index}`,
          sourceUrl: `https://example.test/sold-${index}`,
          inventoryStatus: "sold",
        })),
      ]
    );
    await writeJsonAtomic(
      path.join(runtimeRoot, "data", "products", "danish-products.json"),
      []
    );
    await writeText(runtimeRoot, "scripts/validate-public-product-indexes-v1.mjs", "process.exit(0);\n");
    await writeText(runtimeRoot, "scripts/test-public-products-inventory-default-v1.mjs", "process.exit(0);\n");
    await writeText(runtimeRoot, "package.json", JSON.stringify({
      private: true,
      scripts: { build: "node -e \"process.exit(9)\"" },
    }));
    git(temporaryRoot, ["init", "--initial-branch=main", runtimeRoot]);
    git(runtimeRoot, ["config", "user.email", "fixture@example.invalid"]);
    git(runtimeRoot, ["config", "user.name", "Fixture"]);
    git(runtimeRoot, ["add", "--", "."]);
    git(runtimeRoot, ["commit", "-m", "fixture baseline"]);
    const runtimeBaseSha = git(runtimeRoot, ["rev-parse", "HEAD"]);
    const bareOrigin = path.join(temporaryRoot, "origin.git");
    execFileSync("git", ["clone", "--bare", runtimeRoot, bareOrigin], { stdio: "ignore" });
    git(runtimeRoot, ["remote", "add", "origin", bareOrigin]);
    git(runtimeRoot, ["fetch", "origin"]);
    git(runtimeRoot, ["branch", "--set-upstream-to=origin/main", "main"]);
    const releaseRoot = path.join(temporaryRoot, "release");
    execFileSync("git", ["clone", bareOrigin, releaseRoot], { stdio: "ignore" });
    const largeGitRoot = path.join(temporaryRoot, "large-git-json");
    await fs.promises.mkdir(largeGitRoot, { recursive: true });
    await writeText(largeGitRoot, "large.json", JSON.stringify({ payload: "x".repeat(2 * 1024 * 1024) }));
    git(temporaryRoot, ["init", "--initial-branch=main", largeGitRoot]);
    git(largeGitRoot, ["config", "user.email", "fixture@example.invalid"]);
    git(largeGitRoot, ["config", "user.name", "Fixture"]);
    git(largeGitRoot, ["add", "--", "large.json"]);
    git(largeGitRoot, ["commit", "-m", "large JSON fixture"]);
    const largeJson = readJsonAtGitRef({ runtimeRoot: largeGitRoot, ref: "HEAD", relativePath: "large.json" });
    assert.equal(largeJson.payload.length, 2 * 1024 * 1024);
    assert.ok(GIT_JSON_MAX_BUFFER_BYTES > 2 * 1024 * 1024);
    let preflightDetailCalled = false;
    const preflight = await runSmokingpipesAutoPublishV2({
      stateRoot,
      runtimeRoot,
      cycleId: "2030-01-04",
      skipSync: true,
      preflightOnly: true,
      processDetail: async () => {
        preflightDetailCalled = true;
        throw new Error("preflight must not process details");
      },
    });
    assert.equal(preflight.status, "preflight-passed");
    assert.equal(preflight.networkAccessed, false);
    assert.equal(preflightDetailCalled, false);

    const deadlineCycleId = "2030-01-06";
    const deadlineStateRoot = path.join(temporaryRoot, "deadline-state");
    const deadlineCycle = createCycle({ cycleId: deadlineCycleId });
    deadlineCycle.phase = "ready";
    deadlineCycle.history.push({ at: deadlineCycle.updatedAt, phase: deadlineCycle.phase, reason: "fixture-ready" });
    await writeCycle(deadlineStateRoot, deadlineCycle);
    let deadlineClockCalls = 0;
    const deadlineResult = await runSmokingpipesAutoPublishV2({
      stateRoot: deadlineStateRoot,
      runtimeRoot,
      cycleId: deadlineCycleId,
      skipSync: true,
      timeoutSeconds: 1,
      nowMs: () => (deadlineClockCalls++ === 0 ? 0 : 1001),
      collector: async () => ({ status: "ready-to-bundle", cycle: await readCycle(deadlineStateRoot, deadlineCycleId), networkAccessed: false }),
      bundleBuilder: async () => {
        throw new Error("deadline must prevent bundle/release work");
      },
    });
    assert.equal(deadlineResult.status, "release-retryable");
    assert.equal(deadlineResult.failureStage, "daily-timeout");

    const bundleFailureId = "2030-01-05";
    const bundleFailureCycle = createCycle({ cycleId: bundleFailureId });
    bundleFailureCycle.phase = "ready";
    bundleFailureCycle.collection = {
      ...bundleFailureCycle.collection,
      observedCandidateCount: 1,
      completedDetailIds: ["900000"],
      pendingDetailIds: [],
    };
    bundleFailureCycle.history.push({ at: bundleFailureCycle.updatedAt, phase: bundleFailureCycle.phase, reason: "fixture-ready" });
    await writeCycle(stateRoot, bundleFailureCycle);
    const bundleFailure = await runSmokingpipesAutoPublishV2({
      stateRoot,
      runtimeRoot,
      cycleId: bundleFailureId,
      skipSync: true,
      collector: async () => ({ status: "ready-to-bundle", cycle: await readCycle(stateRoot, bundleFailureId), networkAccessed: false }),
      bundleBuilder: async () => { throw new Error("fixture bundle builder failure"); },
    });
    assert.equal(bundleFailure.status, "release-retryable");
    assert.equal(bundleFailure.failureStage, "bundle-build");
    assert.equal(bundleFailure.networkAccessed, false);
    assert.equal(bundleFailure.publishedCount, 0);
    assert.equal(smokingpipesV2ExitCode(bundleFailure.status), 1);
    const retainedBundleFailureCycle = await readCycle(stateRoot, bundleFailureId);
    assert.equal(retainedBundleFailureCycle.phase, "retryable");
    assert.equal(retainedBundleFailureCycle.failure.stage, "bundle-build");
    const products = [
      ...Array.from({ length: 48 }, (_, index) => listItem(String(900000 + index))),
      listItem("999999", "Falcon"),
    ];
    const listPath = path.join(temporaryRoot, "list.json");
    await writeJsonAtomic(listPath, trustedSnapshot(products));
    const detailProcessor = async (candidate) => ({
      detail: { sourceProductId: candidate.sourceProductId, title: candidate.listTitle },
      convertedProduct: {
        ...structuredClone(template),
        id: "smokingpipes-" + candidate.sourceProductId,
        sourceProductId: candidate.sourceProductId,
        sourceUrl: candidate.sourceUrl,
        brand: candidate.listBrand || "Test Brand",
        rawTitle: candidate.listTitle,
        fullTitle: candidate.listTitle,
        displayNameEn: candidate.listTitle,
        imageUrl: candidate.listPrimaryImage,
        mainImageUrl: candidate.listPrimaryImage,
        detailImageUrl: candidate.listPrimaryImage,
        galleryImages: [candidate.listPrimaryImage],
        price: {
          ...template.price,
          current: { ...template.price.current, rawText: candidate.listPrice, amount: 120 },
          listPrice: { ...template.price.listPrice, rawText: candidate.listPrice, amount: 120 },
        },
      },
      publicReady: true,
    });

    // A live V2 Daily owns one native session for List and Detail. The
    // Collector never falls back to a Playwright launch when native startup
    // fails; it preserves retryable state with an explicit failure stage.
    const nativeFailureStateRoot = path.join(temporaryRoot, "native-cdp-failure-state");
    const nativeFailureResult = await runSmokingpipesCollectOnlyV2({
      stateRoot: nativeFailureStateRoot,
      runtimeRoot,
      cycleId: "2030-01-09",
      live: true,
      launchBrowserSession: async () => {
        throw Object.assign(new Error("fixture CDP endpoint unavailable"), {
          code: "BROWSER_NATIVE_CDP_FAILED",
        });
      },
      fetchCurrentList: async () => {
        throw new Error("native startup failure must not fetch the source");
      },
    });
    assert.equal(nativeFailureResult.status, "collection-retryable");
    assert.equal(nativeFailureResult.cycle.phase, "retryable");
    assert.equal(nativeFailureResult.cycle.failure.stage, "browser-native-cdp-failed");

    const sharedNativeStateRoot = path.join(temporaryRoot, "native-cdp-shared-state");
    let sharedNativeLaunches = 0;
    let sharedNativeCloses = 0;
    let listNativeSession = null;
    const sharedNativeSession = {
      context: { pages: () => [] },
      async close() { sharedNativeCloses += 1; },
    };
    const sharedNativeResult = await runSmokingpipesCollectOnlyV2({
      stateRoot: sharedNativeStateRoot,
      runtimeRoot,
      cycleId: "2030-01-10",
      live: true,
      detailLimit: 50,
      launchBrowserSession: async () => {
        sharedNativeLaunches += 1;
        return sharedNativeSession;
      },
      fetchCurrentList: async ({ browserSession }) => {
        listNativeSession = browserSession;
        return readJson(listPath);
      },
      processDetail: detailProcessor,
    });
    assert.equal(sharedNativeResult.status, "ready-to-bundle");
    assert.equal(sharedNativeLaunches, 1);
    assert.equal(listNativeSession, sharedNativeSession);
    assert.equal(sharedNativeCloses, 1);

    const detailStatistics = collectionSummary({
      candidates: [
        { sourceProductId: "new-complete", changeTypes: ["new-product"], detailStatus: "complete" },
        { sourceProductId: "new-pending", changeTypes: ["new-product"], detailStatus: "pending" },
        { sourceProductId: "sold-complete", changeTypes: ["explicit-out-of-stock"], detailStatus: "complete" },
        { sourceProductId: "price-complete", changeTypes: ["price-change"], detailStatus: "complete" },
        { sourceProductId: "reappeared-complete", changeTypes: ["reappeared"], detailStatus: "complete" },
      ],
    });
    assert.equal(detailStatistics.completedDetailIds.length, 1);
    assert.equal(detailStatistics.pendingDetailIds.length, 1);
    assert.equal(detailStatistics.completedWithoutDetailCount, 3);

    const incompleteThreePageSnapshot = trustedSnapshot([listItem("incomplete-three")], {
      config: { maxPages: 3, requestedMaxPages: 3 },
      summary: {
        expectedPages: 3,
        pagesScanned: 3,
        effectiveScannedPages: 3,
        detectedTotalPages: null,
        detectionConfidence: "low",
        paginationLinksFound: 0,
        normalEndOfListConfirmed: false,
        normalEndOfListPage: null,
      },
    });
    assert.match(
      trustedListReason(incompleteThreePageSnapshot),
      /no trusted pagination total or normal end-of-list evidence/
    );
    const incompleteThreePath = path.join(temporaryRoot, "incomplete-three.json");
    await writeJsonAtomic(incompleteThreePath, incompleteThreePageSnapshot);
    const incompleteThreeResult = await runSmokingpipesCollectOnlyV2({
      stateRoot,
      runtimeRoot,
      cycleId: "2030-01-06",
      listInputPath: incompleteThreePath,
      processDetail: async () => {
        throw new Error("untrusted list must not process details");
      },
    });
    assert.equal(incompleteThreeResult.status, "collection-retryable");
    assert.equal(incompleteThreeResult.cycle.phase, "retryable");
    const incompleteThreePaths = cyclePaths(stateRoot, "2030-01-06");
    assert.equal(fs.existsSync(incompleteThreePaths.listSnapshot), false);
    assert.equal(fs.existsSync(incompleteThreePaths.inventoryDiff), false);
    assert.equal(fs.existsSync(incompleteThreePaths.listManifest), false);
    assert.equal(fs.existsSync(path.join(stateRoot, "cycles", "2030-01-06", "bundles")), false);

    const captchaStateRoot = path.join(temporaryRoot, "captcha-list-state");
    const captchaListPath = path.join(temporaryRoot, "captcha-list.json");
    await writeJsonAtomic(captchaListPath, trustedSnapshot([listItem("captcha-list")], {
      summary: { captchaDetected: true },
    }));
    const captchaResult = await runSmokingpipesCollectOnlyV2({
      stateRoot: captchaStateRoot,
      runtimeRoot,
      cycleId: "2030-01-15",
      listInputPath: captchaListPath,
      processDetail: async () => {
        throw new Error("CAPTCHA list must not process details");
      },
    });
    const captchaPaths = cyclePaths(captchaStateRoot, "2030-01-15");
    assert.equal(captchaResult.status, "collection-retryable");
    assert.equal(captchaResult.cycle.failure.stage, "list");
    assert.equal(fs.existsSync(captchaPaths.listSnapshot), false);
    assert.equal(fs.existsSync(captchaPaths.inventoryDiff), false);
    assert.equal(fs.existsSync(captchaPaths.listManifest), false);

    const listDiffStateRoot = path.join(temporaryRoot, "retained-list-diff-state");
    const listDiffRuntimeRoot = path.join(temporaryRoot, "retained-list-diff-runtime");
    const listDiffProduction = Array.from({ length: 10 }, (_, index) => ({
      ...structuredClone(template),
      id: `smokingpipes-retained-list-baseline-${index}`,
      sourceProductId: `retained-list-baseline-${index}`,
      sourceUrl: `https://example.test/retained-list-baseline-${index}`,
      inventoryStatus: "available",
    }));
    await writeJsonAtomic(
      path.join(listDiffRuntimeRoot, "data", "products", "smokingpipes-products.json"),
      listDiffProduction
    );
    const listDiffSnapshot = trustedSnapshot([listItem("retained-list-diff")]);
    let listDiffFetches = 0;
    let listDiffLaunches = 0;
    let listDiffDetails = 0;
    const listDiffFirst = await runSmokingpipesCollectOnlyV2({
      stateRoot: listDiffStateRoot,
      runtimeRoot: listDiffRuntimeRoot,
      cycleId: "2030-01-16",
      live: true,
      launchBrowserSession: async () => {
        listDiffLaunches += 1;
        return { async close() {} };
      },
      fetchCurrentList: async () => {
        listDiffFetches += 1;
        return structuredClone(listDiffSnapshot);
      },
      processDetail: async () => {
        listDiffDetails += 1;
        throw new Error("list-diff must not process details");
      },
    });
    const listDiffPaths = cyclePaths(listDiffStateRoot, "2030-01-16");
    assert.equal(listDiffFirst.status, "collection-retryable");
    assert.equal(listDiffFirst.cycle.phase, "retryable");
    assert.equal(listDiffFirst.cycle.failure.stage, "list-diff");
    assert.equal(listDiffFirst.networkAccessed, true);
    assert.equal(listDiffFetches, 1);
    assert.equal(listDiffLaunches, 1);
    assert.equal(listDiffDetails, 0);
    assert.equal(fs.existsSync(listDiffPaths.listSnapshot), true);
    assert.equal(fs.existsSync(listDiffPaths.inventoryDiff), true);
    assert.equal(fs.existsSync(listDiffPaths.listManifest), true);
    assert.equal(fs.existsSync(listDiffPaths.legacyProgressiveState), false);
    assert.equal(fs.existsSync(listDiffPaths.bundleRoot), false);
    const retainedListDiff = await readJson(listDiffPaths.inventoryDiff);
    assert.ok(retainedListDiff.fatalWarnings.length > 0);
    assert.equal(listDiffFirst.cycle.failure.message, retainedListDiff.fatalWarnings[0]);
    assert.deepEqual(listDiffFirst.cycle.failure.fatalWarnings, retainedListDiff.fatalWarnings);
    assert.deepEqual(listDiffFirst.cycle.failure.applyBlockedReasons, retainedListDiff.applyBlockedReasons);
    assert.equal(listIntegrityReason(listDiffSnapshot, retainedListDiff), null);
    assert.equal(diffSafetyReason(retainedListDiff), retainedListDiff.fatalWarnings[0]);
    assert.deepEqual(
      await readJson(path.join(listDiffRuntimeRoot, "data", "products", "smokingpipes-products.json")),
      listDiffProduction
    );
    const listDiffSecond = await runSmokingpipesCollectOnlyV2({
      stateRoot: listDiffStateRoot,
      runtimeRoot: listDiffRuntimeRoot,
      cycleId: "2030-01-16",
      live: true,
      launchBrowserSession: async () => {
        listDiffLaunches += 1;
        throw new Error("retained list-diff must not launch Chrome");
      },
      fetchCurrentList: async () => {
        listDiffFetches += 1;
        throw new Error("retained list-diff must not fetch Smokingpipes");
      },
      processDetail: async () => {
        listDiffDetails += 1;
        throw new Error("retained list-diff must not process details");
      },
    });
    assert.equal(listDiffSecond.status, "collection-retryable");
    assert.equal(listDiffSecond.cycle.failure.stage, "list-diff");
    assert.equal(listDiffSecond.networkAccessed, false);
    assert.equal(listDiffFetches, 1);
    assert.equal(listDiffLaunches, 1);
    assert.equal(listDiffDetails, 0);

    const approvalRuntimeRoot = path.join(temporaryRoot, "retained-list-diff-approval-runtime");
    await writeJsonAtomic(
      path.join(approvalRuntimeRoot, "data", "products", "smokingpipes-products.json"),
      []
    );
    const approvedWarning =
      "Disappeared candidates are 36.61% of historical available inventory; maximum is 35%.";
    const retainedApprovalSnapshot = (summary = {}) => trustedSnapshot([], {
      summary: {
        pagesScanned: 2,
        ...summary,
      },
    });
    const retainedApprovalDiff = (overrides = {}) => ({
      allowApply: false,
      fatalWarnings: [approvedWarning],
      applyBlockedReasons: ["fatal safety warnings are present"],
      coverage: {
        expectedPages: 2,
        pagesScanned: 2,
        fullExpectedRangeScanned: true,
      },
      counts: {
        existingAvailable: 6291,
        currentAvailable: 5081,
        disappeared: 2303,
        suspicious: 0,
        blockedDuplicates: 0,
      },
      ratios: {
        disappearedVsHistoricalAvailable: 0.36607852487680814,
      },
      newIds: [],
      reappearedIds: [],
      disappearedIds: [],
      ...overrides,
    });
    async function createRetainedListDiffApprovalFixture({
      cycleId = "2026-08-28",
      snapshot = retainedApprovalSnapshot(),
      diff = retainedApprovalDiff(),
    } = {}) {
      const fixtureStateRoot = path.join(
        temporaryRoot,
        `retained-list-diff-approval-${cycleId}-${Math.random().toString(16).slice(2)}`
      );
      const fixturePaths = cyclePaths(fixtureStateRoot, cycleId);
      await writeJsonAtomic(fixturePaths.listSnapshot, snapshot);
      await writeJsonAtomic(fixturePaths.inventoryDiff, diff);
      let fixtureCycle = (await loadOrCreateCycle({ stateRoot: fixtureStateRoot, cycleId })).cycle;
      fixtureCycle = await transitionCycle({
        stateRoot: fixtureStateRoot,
        cycle: fixtureCycle,
        phase: "retryable",
        reason: "fixture-list-diff",
        patch: {
          collection: {
            ...fixtureCycle.collection,
            trustedSnapshot: { path: `cycles/${cycleId}/list/snapshot.json` },
          },
          failure: {
            stage: "list-diff",
            message: diff.fatalWarnings[0],
            fatalWarnings: structuredClone(diff.fatalWarnings),
            applyBlockedReasons: structuredClone(diff.applyBlockedReasons),
          },
        },
      });
      return { fixtureStateRoot, fixturePaths, fixtureCycle, snapshot, diff };
    }
    async function runRetainedListDiffApprovalFixture(fixture, approveRetainedListDiff) {
      let fetches = 0;
      let launches = 0;
      const result = await runSmokingpipesCollectOnlyV2({
        stateRoot: fixture.fixtureStateRoot,
        runtimeRoot: approvalRuntimeRoot,
        cycleId: fixture.fixtureCycle.cycleId,
        live: true,
        approveRetainedListDiff,
        launchBrowserSession: async () => {
          launches += 1;
          throw new Error("retained approval must not launch List Chrome");
        },
        fetchCurrentList: async () => {
          fetches += 1;
          throw new Error("retained approval must not fetch Smokingpipes");
        },
        processDetail: async () => {
          throw new Error("approved fixture has no detail candidates");
        },
      });
      return { result, fetches, launches };
    }

    const noApprovalFixture = await createRetainedListDiffApprovalFixture();
    const noApproval = await runRetainedListDiffApprovalFixture(noApprovalFixture, false);
    assert.equal(noApproval.result.status, "collection-retryable");
    assert.equal(noApproval.result.cycle.phase, "retryable");
    assert.equal(noApproval.fetches, 0);
    assert.equal(noApproval.launches, 0);

    const rejectionCases = [
      ["cycle", { cycleId: "2026-08-29" }],
      ["fatal warning", { diff: retainedApprovalDiff({ fatalWarnings: ["different fatal warning"] }) }],
      ["disappeared", { diff: retainedApprovalDiff({ counts: { existingAvailable: 6291, currentAvailable: 5081, disappeared: 2302, suspicious: 0, blockedDuplicates: 0 } }) }],
      ["suspicious", { diff: retainedApprovalDiff({ counts: { existingAvailable: 6291, currentAvailable: 5081, disappeared: 2303, suspicious: 1, blockedDuplicates: 0 } }) }],
      ["blocked duplicates", { diff: retainedApprovalDiff({ counts: { existingAvailable: 6291, currentAvailable: 5081, disappeared: 2303, suspicious: 0, blockedDuplicates: 1 } }) }],
      ["list integrity", { snapshot: retainedApprovalSnapshot({ failedPages: [1] }) }],
    ];
    for (const [name, options] of rejectionCases) {
      const fixture = await createRetainedListDiffApprovalFixture(options);
      const rejected = await runRetainedListDiffApprovalFixture(fixture, true);
      assert.equal(rejected.result.status, "collection-retryable", name);
      assert.equal(rejected.result.cycle.phase, "retryable", name);
      assert.equal(rejected.fetches, 0, name);
      assert.equal(rejected.launches, 0, name);
    }
    for (const [name, diff] of [
      ["apply-blocked reason", retainedApprovalDiff({ applyBlockedReasons: ["different blocked reason"] })],
      ["disappeared ratio", retainedApprovalDiff({ ratios: { disappearedVsHistoricalAvailable: 0.36 } })],
      ["missing snapshot", null],
      ["missing diff", null],
    ]) {
      assert.notEqual(
        retainedListDiffApprovalReason({
          cycleId: "2026-08-28",
          cycle: noApprovalFixture.fixtureCycle,
          snapshot: name === "missing snapshot" ? null : noApprovalFixture.snapshot,
          diff: name === "missing diff" ? null : diff,
        }),
        null,
        name
      );
    }

    const normalOtherCycleFixture = await createRetainedListDiffApprovalFixture({ cycleId: "2026-08-29" });
    const normalOtherCycle = await runRetainedListDiffApprovalFixture(normalOtherCycleFixture, false);
    assert.equal(normalOtherCycle.result.status, "collection-retryable");
    assert.equal(normalOtherCycle.result.error, approvedWarning);

    const approvedFixture = await createRetainedListDiffApprovalFixture();
    const diffBeforeApproval = await fs.promises.readFile(approvedFixture.fixturePaths.inventoryDiff, "utf8");
    const snapshotBeforeApproval = await fs.promises.readFile(approvedFixture.fixturePaths.listSnapshot, "utf8");
    assert.equal(
      retainedListDiffApprovalReason({
        cycleId: approvedFixture.fixtureCycle.cycleId,
        cycle: approvedFixture.fixtureCycle,
        snapshot: approvedFixture.snapshot,
        diff: approvedFixture.diff,
      }),
      null
    );
    const approved = await runRetainedListDiffApprovalFixture(approvedFixture, true);
    assert.equal(approved.result.status, "ready-to-bundle");
    assert.equal(approved.fetches, 0);
    assert.equal(approved.launches, 0);
    assert.ok(
      approved.result.cycle.history.some(
        (entry) => entry.phase === "collecting" && entry.reason === "explicit-retained-list-diff-approval-20260828"
      )
    );
    assert.equal(approved.result.cycle.failure, null);
    assert.equal(
      await fs.promises.readFile(approvedFixture.fixturePaths.inventoryDiff, "utf8"),
      diffBeforeApproval
    );
    assert.equal(
      await fs.promises.readFile(approvedFixture.fixturePaths.listSnapshot, "utf8"),
      snapshotBeforeApproval
    );

    const detectedPaginationSnapshot = trustedSnapshot([listItem("detected-pagination")], {
      summary: {
        expectedPages: 105,
        effectiveScannedPages: 105,
        detectedTotalPages: 105,
        detectionConfidence: "high",
      },
    });
    assert.equal(trustedListReason(detectedPaginationSnapshot), null);

    const normalEndOfListSnapshot = trustedSnapshot([listItem("normal-end")], {
      pages: Array.from({ length: 104 }, (_, index) => ({ page: index + 1 })),
      summary: {
        expectedPages: 104,
        effectiveScannedPages: 104,
        detectedTotalPages: null,
        detectionConfidence: "low",
        normalEndOfListConfirmed: true,
        normalEndOfListPage: 105,
      },
    });
    assert.equal(trustedListReason(normalEndOfListSnapshot), null);

    // V2 must not inherit V1's one-off duplicate snapshot SHA exception.
    // Unclassified duplicates remain fail-closed; classified small anomalies
    // are isolated while large anomalies remain fail-closed.
    const legacyDuplicateSnapshot = trustedSnapshot(
      Array.from({ length: 5000 }, (_, index) => listItem(`duplicate-${index}`)),
      { summary: { duplicateSourceProductIds: ["duplicate-1"] } }
    );
    const v2DuplicateDiff = buildInventoryDiff(
      legacyDuplicateSnapshot,
      { products: [template] },
      {
        maxAutoApply: 10000,
        snapshotSha256: "legacy-authorization-must-not-be-used",
        legacyDuplicateSnapshotSha256: "legacy-authorization-must-not-be-used",
        allowLegacyDuplicateSnapshotOverride: false,
      }
    );
    assert.equal(v2DuplicateDiff.legacyDuplicateOverride, null);
    assert.equal(v2DuplicateDiff.counts.suspiciousDuplicates, 1);
    assert.match(
      trustedListReason(legacyDuplicateSnapshot, v2DuplicateDiff),
      /suspicious duplicate source product IDs/
    );

    const duplicateFixtureProducts = Array.from(
      { length: 5244 },
      (_, index) => listItem(String(800000 + index))
    );
    const duplicateFixtureExisting = (products) => ({
      products: products.map((product) => ({
        source: "smokingpipes",
        id: `smokingpipes-${product.sourceProductId}`,
        sourceProductId: product.sourceProductId,
        sourceUrl: product.sourceUrl,
        inventoryStatus: "available",
      })),
    });
    const duplicateFixtureDiff = (products, summary) =>
      buildInventoryDiff(
        trustedSnapshot(products, { summary }),
        duplicateFixtureExisting(products),
        { maxAutoApply: 10000, allowLegacyDuplicateSnapshotOverride: false }
      );

    const noDuplicateDiff = duplicateFixtureDiff(duplicateFixtureProducts, {
      productsExtracted: 5244,
      uniqueProducts: 5244,
      duplicateSourceProductIds: [],
      suspiciousDuplicateSourceProductIds: [],
      duplicateStats: {
        totalDuplicateIds: 0,
        safeDuplicateCount: 0,
        suspiciousDuplicateCount: 0,
      },
    });
    assert.equal(noDuplicateDiff.allowApply, true);
    assert.equal(noDuplicateDiff.duplicateHandling.isolatedDuplicateCount, 0);

    const safePaginationDuplicateSnapshot = trustedSnapshot(duplicateFixtureProducts.slice(0, 5243), {
      summary: {
        productsExtracted: 5244,
        uniqueProducts: 5243,
        duplicateSourceProductIds: ["800000"],
        suspiciousDuplicateSourceProductIds: [],
        duplicateStats: {
          totalDuplicateIds: 1,
          safeDuplicateCount: 1,
          suspiciousDuplicateCount: 0,
          suspiciousDuplicateIds: [],
        },
      },
    });
    const safePaginationDuplicateDiff = buildInventoryDiff(
      safePaginationDuplicateSnapshot,
      duplicateFixtureExisting(safePaginationDuplicateSnapshot.products),
      { maxAutoApply: 10000, allowLegacyDuplicateSnapshotOverride: false }
    );
    assert.equal(safePaginationDuplicateDiff.allowApply, true);
    assert.deepEqual(safePaginationDuplicateDiff.duplicateHandling.records, [
      {
        sourceProductId: "800000",
        duplicateType: "safe",
        type: "safe",
        action: "deduplicated",
        conflicts: [],
      },
    ]);
    assert.equal(
      trustedListReason(safePaginationDuplicateSnapshot, safePaginationDuplicateDiff),
      null
    );

    const smallSuspiciousDuplicateDiff = duplicateFixtureDiff(
      duplicateFixtureProducts.slice(0, 5242),
      {
        productsExtracted: 5244,
        uniqueProducts: 5242,
        duplicateSourceProductIds: ["800000", "800001"],
        suspiciousDuplicateSourceProductIds: ["800000", "800001"],
        duplicateStats: {
          totalDuplicateIds: 2,
          safeDuplicateCount: 0,
          suspiciousDuplicateCount: 2,
        },
      }
    );
    assert.equal(smallSuspiciousDuplicateDiff.allowApply, true);
    assert.equal(smallSuspiciousDuplicateDiff.counts.isolatedDuplicates, 2);
    assert.equal(smallSuspiciousDuplicateDiff.counts.blockedDuplicates, 0);
    assert.equal(smallSuspiciousDuplicateDiff.duplicateHandling.unique, 5242);
    assert.equal(trustedListReason({ products: duplicateFixtureProducts.slice(0, 5242), summary: {
      expectedPages: 2, effectiveScannedPages: 2, detectedTotalPages: 2, detectionConfidence: "high",
      fullExpectedRangeScanned: true, failedPages: [], captchaDetected: false, verificationDetected: false,
    } }, smallSuspiciousDuplicateDiff), null);

    const largeSuspiciousIds = Array.from({ length: 100 }, (_, index) => String(800000 + index));
    const largeSuspiciousDuplicateDiff = duplicateFixtureDiff(
      duplicateFixtureProducts.slice(0, 5144),
      {
        productsExtracted: 5244,
        uniqueProducts: 5144,
        duplicateSourceProductIds: largeSuspiciousIds,
        suspiciousDuplicateSourceProductIds: largeSuspiciousIds,
        duplicateStats: {
          totalDuplicateIds: 100,
          safeDuplicateCount: 0,
          suspiciousDuplicateCount: 100,
        },
      }
    );
    assert.equal(largeSuspiciousDuplicateDiff.allowApply, false);
    assert.equal(largeSuspiciousDuplicateDiff.counts.blockedDuplicates, 100);
    assert.match(
      trustedListReason({ products: duplicateFixtureProducts.slice(0, 5144), summary: {
        expectedPages: 2, effectiveScannedPages: 2, detectedTotalPages: 2, detectionConfidence: "high",
        fullExpectedRangeScanned: true, failedPages: [], captchaDetected: false, verificationDetected: false,
      } }, largeSuspiciousDuplicateDiff),
      /suspicious duplicate source product IDs/
    );

    const oosRegressionId = "oos-regression";
    const availableOosItem = listItem(oosRegressionId);
    const explicitOosItem = {
      ...availableOosItem,
      rawListStatus: "SOLD OUT",
      rawText: "SOLD OUT",
    };
    const soldProduction = {
      ...structuredClone(template),
      id: `smokingpipes-${oosRegressionId}`,
      sourceProductId: oosRegressionId,
      sourceUrl: availableOosItem.sourceUrl,
      inventoryStatus: "sold",
    };
    const availableProduction = {
      ...soldProduction,
      inventoryStatus: "available",
    };
    const oosSummary = {
      expectedPages: 1,
      pagesScanned: 1,
      fullExpectedRangeScanned: true,
      captchaDetected: false,
      verificationDetected: false,
    };
    const availableReappearedDiff = buildInventoryDiff(
      { products: [availableOosItem], summary: oosSummary },
      { products: [soldProduction] }
    );
    assert.deepEqual(availableReappearedDiff.reappearedIds, [oosRegressionId]);
    const explicitOosDiff = buildInventoryDiff(
      { products: [explicitOosItem], summary: oosSummary },
      { products: [soldProduction] }
    );
    assert.deepEqual(explicitOosDiff.reappearedIds, []);
    const reappearedState = ingestProgressiveListSnapshot({
      state: createProgressiveDailyState({
        dailyRunId: "oos-reappeared-available",
        expectedPages: 1,
        now: "2030-01-01T00:00:00.000Z",
      }),
      currentPayload: { products: [availableOosItem], summary: oosSummary },
      diffPayload: availableReappearedDiff,
      productionProducts: [soldProduction],
      runId: "oos-reappeared-available",
      now: "2030-01-01T00:00:00.000Z",
    });
    assert.ok(reappearedState.candidates[0].changeTypes.includes("reappeared"));
    const firstExplicitOosState = ingestProgressiveListSnapshot({
      state: createProgressiveDailyState({
        dailyRunId: "oos-explicit-first",
        expectedPages: 1,
        now: "2030-01-01T00:00:00.000Z",
      }),
      currentPayload: { products: [explicitOosItem], summary: oosSummary },
      diffPayload: buildInventoryDiff(
        { products: [explicitOosItem], summary: oosSummary },
        { products: [availableProduction] }
      ),
      productionProducts: [availableProduction],
      runId: "oos-explicit-first",
      now: "2030-01-01T00:00:00.000Z",
    });
    assert.ok(firstExplicitOosState.candidates[0].changeTypes.includes("explicit-out-of-stock"));
    assert.equal(firstExplicitOosState.candidates[0].changeTypes.includes("reappeared"), false);
    assert.equal(firstExplicitOosState.candidates[0].inventoryStatus, "sold");
    const secondExplicitOosState = ingestProgressiveListSnapshot({
      state: firstExplicitOosState,
      currentPayload: { products: [explicitOosItem], summary: oosSummary },
      diffPayload: explicitOosDiff,
      productionProducts: [soldProduction],
      runId: "oos-explicit-second",
      now: "2030-01-01T01:00:00.000Z",
    });
    assert.ok(secondExplicitOosState.candidates[0].changeTypes.includes("explicit-out-of-stock"));
    assert.equal(secondExplicitOosState.candidates[0].changeTypes.includes("reappeared"), false);
    assert.equal(secondExplicitOosState.candidates[0].inventoryStatus, "sold");

    const cappedWithoutEndSnapshot = trustedSnapshot([listItem("capped-without-end")], {
      config: { maxPages: 200, requestedMaxPages: 200 },
      summary: {
        expectedPages: 200,
        effectiveScannedPages: 200,
        detectedTotalPages: null,
        detectionConfidence: "low",
        normalEndOfListConfirmed: false,
        normalEndOfListPage: null,
      },
    });
    assert.match(
      trustedListReason(cappedWithoutEndSnapshot),
      /no trusted pagination total or normal end-of-list evidence/
    );
    assert.equal(
      trustedListReason(detectedPaginationSnapshot, { fatalWarnings: ["fixture"] }),
      "fixture"
    );
    assert.equal(SMOKINGPIPES_V2_LIST_MAX_PAGES, 200);
    assert.deepEqual(SMOKINGPIPES_V2_DETAIL_PACING, {
      detailWarmupMinMs: 4000,
      detailWarmupMaxMs: 10000,
      detailBatchSize: 20,
      detailBatchCooldownMinMs: 30000,
      detailBatchCooldownMaxMs: 60000,
    });

    const first = await runSmokingpipesCollectOnlyV2({
      stateRoot,
      runtimeRoot,
      cycleId: "2030-01-01",
      listInputPath: listPath,
      detailLimit: 24,
      processDetail: detailProcessor,
    });
    assert.equal(first.status, "enriching-details", first.error);
    assert.equal(first.cycle.collection.pendingDetailIds.length, 24);
    const second = await runSmokingpipesCollectOnlyV2({
      stateRoot,
      runtimeRoot,
      cycleId: "2030-01-01",
      detailLimit: 24,
      processDetail: detailProcessor,
    });
    assert.equal(second.status, "ready-to-bundle");
    assert.equal(second.networkAccessed, false);
    assert.equal(second.cycle.collection.completedDetailIds.length, 48, JSON.stringify(second.cycle.collection));
    assert.equal(fs.existsSync(path.join(stateRoot, "details", "900000.json")), true);
    assert.equal(fs.existsSync(path.join(stateRoot, "details", "999999.json")), false);

    // A Daily invocation is permanently capped to one 50-item Detail chunk,
    // even when the caller asks for more work. The remaining queue must be
    // retained for a later natural invocation rather than drained in a loop.
    const fiftyItemStateRoot = path.join(temporaryRoot, "fifty-item-detail-state");
    const fiftyItemListPath = path.join(temporaryRoot, "fifty-item-detail-list.json");
    const fiftyItemIds = Array.from({ length: 120 }, (_, index) => String(950000 + index));
    await writeJsonAtomic(fiftyItemListPath, trustedSnapshot(fiftyItemIds.map((id) => listItem(id))));
    let fiftyItemDetailRequests = 0;
    const fiftyItemRun = await runSmokingpipesCollectOnlyV2({
      stateRoot: fiftyItemStateRoot,
      runtimeRoot,
      cycleId: "2030-01-07",
      listInputPath: fiftyItemListPath,
      detailLimit: 120,
      processDetail: async (candidate) => {
        fiftyItemDetailRequests += 1;
        return detailProcessor(candidate);
      },
    });
    assert.equal(fiftyItemRun.status, "enriching-details");
    assert.equal(fiftyItemRun.cycle.phase, "details");
    assert.equal(fiftyItemDetailRequests, 50);
    assert.equal(fiftyItemRun.cycle.collection.completedDetailIds.length, 50);
    assert.equal(fiftyItemRun.cycle.collection.pendingDetailIds.length, 70);

    // A deadline stops before the next Detail begins, persists the already
    // completed checkpoint, and leaves the remaining queue for a later Daily.
    const detailDeadlineStateRoot = path.join(temporaryRoot, "detail-deadline-state");
    let detailDeadlineNow = 0;
    let detailDeadlineRequests = 0;
    const detailDeadlineResult = await runSmokingpipesCollectOnlyV2({
      stateRoot: detailDeadlineStateRoot,
      runtimeRoot,
      cycleId: "2030-01-08",
      listInputPath: listPath,
      detailLimit: 50,
      deadline: { deadlineAtMs: 100, nowMs: () => detailDeadlineNow },
      processDetail: async (candidate) => {
        detailDeadlineRequests += 1;
        detailDeadlineNow = 100;
        return detailProcessor(candidate);
      },
    });
    assert.equal(detailDeadlineResult.status, "enriching-details", JSON.stringify(detailDeadlineResult));
    assert.equal(detailDeadlineResult.cycle.phase, "retryable");
    assert.equal(detailDeadlineRequests, 1);
    assert.equal(detailDeadlineResult.cycle.collection.completedDetailIds.length, 1);
    assert.equal(detailDeadlineResult.cycle.collection.pendingDetailIds.length, 47);
    assert.equal(detailDeadlineResult.cycle.failure.stage, "daily-deadline");

    const expiredStateRoot = path.join(temporaryRoot, "expired-black-friday-state");
    const expiredCycle = await writeCycle(expiredStateRoot, {
      ...createCycle({ cycleId: "2026-11-27" }),
      phase: "retryable",
      failure: {
        stage: "bundle-build",
        message: "bundle selected IDs exceed maxAutoApply: 3233 > 2000",
      },
    });
    const expiredNow = new Date("2026-12-01T12:30:00.000Z");
    const expiredIndex = await readJson(path.join(expiredStateRoot, "latest.json"));
    const afterBlackFriday = await resolveActiveSmokingpipesCycle({ stateRoot: expiredStateRoot, now: expiredNow });
    assert.equal(afterBlackFriday.cycleId, "2026-12-01");
    assert.deepEqual(afterBlackFriday.supersededLatest, expiredIndex);
    const explicitExpired = await resolveActiveSmokingpipesCycle({
      stateRoot: expiredStateRoot,
      cycleId: expiredCycle.cycleId,
      now: expiredNow,
    });
    assert.deepEqual(explicitExpired.cycle, expiredCycle);
    const beforeExpiry = await resolveActiveSmokingpipesCycle({
      stateRoot: expiredStateRoot,
      now: new Date("2026-11-30T12:30:00.000Z"),
    });
    assert.equal(beforeExpiry.cycleId, expiredCycle.cycleId);

    const legacyBaselineRoot = path.join(temporaryRoot, "legacy-falcon-baseline");
    const legacyFalcon = {
      ...structuredClone(template),
      id: "smokingpipes-legacy-falcon",
      sourceProductId: "legacy-falcon",
      brand: "Falcon",
      brandName: "Falcon",
    };
    await writeJsonAtomic(
      path.join(legacyBaselineRoot, "data", "products", "smokingpipes-products.json"),
      [legacyFalcon]
    );
    await writeJsonAtomic(
      path.join(legacyBaselineRoot, "data", "products", "danish-products.json"),
      []
    );
    await writeJsonAtomic(
      path.join(legacyBaselineRoot, "data", "products", "gqtobaccos-products.json"),
      [{
        id: "gqtobaccos-retained", source: "gqtobaccos", sourceProductId: "retained",
        sourceUrl: "https://example.test/gq-retained", title: "Retained Corn Cob",
        rawTitle: "Retained Corn Cob", brand: "MM Corn Cobs", entityType: "offer",
        inventoryStatus: "available", publicIndexEligible: true, publiclySellable: true,
        publicEligibility: { publicIndexEligible: true }, detailComplete: true,
        mainImageUrl: "https://example.test/gq.jpg", detailImages: ["https://example.test/gq.jpg"],
        sourcePriceGBP: 10, sourcePriceCurrency: "GBP", shape: "Billiard", material: "Corn Cob",
      }]
    );
    const retryBundleOptions = {
      stateRoot,
      cycleId: "2030-01-01",
      baselineRoot: legacyBaselineRoot,
      baseMainSha: "fixture-base",
      generatorCommitSha: "fixture-generator",
    };
    let failedBundleBuild;
    await assert.rejects(
      buildSmokingpipesReleaseBundleV2({ ...retryBundleOptions, maxAutoApply: 1 }),
      (error) => {
        assert.match(error.message, /bundle selected IDs exceed maxAutoApply/);
        failedBundleBuild = error.message;
        return true;
      }
    );
    const cycleBeforeRetry = await readCycle(stateRoot, retryBundleOptions.cycleId);
    await transitionCycle({
      stateRoot,
      cycle: cycleBeforeRetry,
      phase: "retryable",
      reason: "bundle-build-failed",
      patch: { failure: { stage: "bundle-build", message: failedBundleBuild } },
    });
    const resumedAfterBuildFailure = await runSmokingpipesCollectOnlyV2({
      stateRoot,
      runtimeRoot,
      cycleId: retryBundleOptions.cycleId,
      live: false,
    });
    assert.equal(resumedAfterBuildFailure.status, "release-resume-required");
    assert.equal(resumedAfterBuildFailure.networkAccessed, false);
    assert.equal(resumedAfterBuildFailure.cycle.bundle?.bundleId, undefined);
    const built = await buildSmokingpipesReleaseBundleV2({
      ...retryBundleOptions,
      maxAutoApply: 3233,
    });
    assert.equal(built.status, "bundle-ready");
    assert.equal(built.manifest.maxAutoApply, 3233);
    const retainedCatalog = await readJson(path.join(built.bundleRoot, "outputs", "data", "generated", "public-products", "catalog.json"));
    const lookupPath = path.join(built.bundleRoot, "outputs", "data", "generated", "public-products", "detail-lookup.json");
    const lookupText = await fs.promises.readFile(lookupPath, "utf8");
    const retainedLookup = JSON.parse(lookupText);
    assert.equal(lookupText, `${JSON.stringify(retainedLookup)}\n`, "bundle detail lookup must be serialized without indentation");
    assert.equal(retainedCatalog.products.some((product) => product.id === "gqtobaccos-retained"), true);
    assert.ok(retainedLookup.byId["gqtobaccos-retained"]);
    const validation = await validateSmokingpipesReleaseBundleV2({
      bundleRoot: built.bundleRoot,
      baselineRoot: legacyBaselineRoot,
    });
    assert.equal(validation.valid, true, validation.blockers.join("; "));
    assert.equal(built.manifest.selectedIds.includes("legacy-falcon"), true);
    const outputProducts = await readJson(
      path.join(built.bundleRoot, "outputs", "data", "products", "smokingpipes-products.json")
    );
    const publicManifest = await readJson(
      path.join(built.bundleRoot, "outputs", "data", "generated", "public-products", "manifest.json")
    );
    const stagingPath = path.join(built.bundleRoot, "outputs", "data", "products", "unified-products-staging.json");
    assert.equal(publicManifest.generatorVersion, "smokingpipes-release-bundle-v2");
    assert.equal(publicManifest.inputHashes, undefined);
    assert.ok(Array.isArray(built.manifest.outputFiles));
    assert.ok(built.manifest.outputFiles.includes("data/products/unified-products-staging.json"));
    assert.equal(outputProducts.some((product) => /falcon/i.test(String(product.brand || product.brandName || ""))), false);
    if (process.argv.includes("--bundle-sources-only")) {
      console.log("PASS Smokingpipes bundle retains GQ catalog and detail lookup; bundle validation passed");
      return;
    }
    // An innocuous formatting-only byte change is not a publishing gate. The
    // final validator evaluates the rebuilt product structure and diff, not a
    // SHA authorization token.
    await fs.promises.appendFile(stagingPath, "\n", "utf8");
    const formattingOnlyValidation = await validateSmokingpipesReleaseBundleV2({
      bundleRoot: built.bundleRoot,
      baselineRoot: legacyBaselineRoot,
    });
    assert.equal(formattingOnlyValidation.valid, true, formattingOnlyValidation.blockers.join("; "));

    const invalidBundleRoot = path.join(temporaryRoot, "invalid-bundle");
    await writeJsonAtomic(path.join(invalidBundleRoot, "manifest.json"), {
      schemaVersion: "smokingpipes-release-bundle-v2",
      bundleId: "invalid-fixture-bundle",
      baseMainSha: runtimeBaseSha,
      selectedIds: ["invalid-fixture"],
      actualAppliedCount: 1,
      maxAutoApply: 10,
      changeTypeCounts: { other: 1 },
      featuredExcluded: true,
      outputFiles: ["data/products/smokingpipes-products.json"],
    });
    await writeJsonAtomic(path.join(invalidBundleRoot, "summary.json"), {});
    await writeJsonAtomic(path.join(invalidBundleRoot, "changes.json"), []);
    const validatorFailure = runPublisher([
      "-StateRoot", stateRoot,
      "-CycleId", "2030-01-01",
      "-BundleRoot", invalidBundleRoot,
      "-ReleaseRoot", releaseRoot,
      "-RuntimeRoot", workspaceRoot,
    ]);
    assert.notEqual(validatorFailure.status, 0);
    assert.match(`${validatorFailure.stdout}\n${validatorFailure.stderr}`, /release-retryable/);
    assert.equal(git(releaseRoot, ["status", "--short"]), "");

    const publishBundle = await buildSmokingpipesReleaseBundleV2({
      stateRoot,
      cycleId: "2030-01-01",
      runtimeRoot,
      baseMainSha: runtimeBaseSha,
      generatorCommitSha: runtimeBaseSha,
      maxAutoApply: 2000,
    });
    assert.equal(publishBundle.status, "bundle-ready");
    const buildFailure = runPublisher([
      "-StateRoot", stateRoot,
      "-CycleId", "2030-01-01",
      "-BundleRoot", publishBundle.bundleRoot,
      "-ReleaseRoot", releaseRoot,
      "-RuntimeRoot", workspaceRoot,
    ]);
    assert.notEqual(buildFailure.status, 0);
    assert.match(`${buildFailure.stdout}\n${buildFailure.stderr}`, /release-retryable/);
    assert.equal(git(releaseRoot, ["status", "--short"]), "");
    assert.equal(
      git(releaseRoot, ["rev-parse", "HEAD"]),
      git(releaseRoot, ["rev-parse", "origin/main"]),
      `${buildFailure.stdout}\n${buildFailure.stderr}`
    );

    const retainedDetail = await readJson(path.join(stateRoot, "details", "900000.json"));
    const releaseRetry = await readCycle(stateRoot, "2030-01-01");
    assert.equal(releaseRetry.phase, "ready");
    await transitionCycle({ stateRoot, cycle: releaseRetry, phase: "retryable", reason: "fixture-orchestrator-retry" });
    assert.equal((await readJson(path.join(stateRoot, "details", "900000.json"))).sourceProductId, retainedDetail.sourceProductId);
    const retry = await runSmokingpipesCollectOnlyV2({
      stateRoot,
      runtimeRoot,
      cycleId: "2030-01-01",
      detailLimit: 24,
      processDetail: detailProcessor,
    });
    assert.equal(retry.status, "release-resume-required");
    assert.equal(retry.networkAccessed, false);

    async function createRetainedBundleFixture({ cycleId, count, legacyGeneratorCommitSha }) {
      const listInputPath = path.join(temporaryRoot, `${cycleId}-list.json`);
      const ids = Array.from({ length: count }, (_, index) => String(930000 + index));
      await writeJsonAtomic(listInputPath, trustedSnapshot(ids.map((id) => listItem(id))));
      let collected = await runSmokingpipesCollectOnlyV2({
        stateRoot,
        runtimeRoot,
        cycleId,
        listInputPath,
        detailLimit: count,
        processDetail: detailProcessor,
      });
      if (count > 50) {
        // Separate scheduled invocations may continue a retained queue. Each
        // invocation remains exactly one protected 50-detail chunk.
        assert.equal(collected.status, "enriching-details", JSON.stringify(collected.cycle?.collection));
        assert.equal(collected.cycle.collection.completedDetailIds.length, 50);
        collected = await runSmokingpipesCollectOnlyV2({
          stateRoot,
          runtimeRoot,
          cycleId,
          detailLimit: count,
          processDetail: detailProcessor,
        });
      }
      assert.equal(collected.status, "ready-to-bundle", JSON.stringify(collected.cycle?.collection));
      assert.equal(collected.networkAccessed, false);
      assert.equal(collected.cycle.collection.completedDetailIds.length, count);
      assert.equal(collected.cycle.collection.pendingDetailIds.length, 0);
      const retained = await buildSmokingpipesReleaseBundleV2({
        stateRoot,
        cycleId,
        runtimeRoot,
        baseMainSha: runtimeBaseSha,
        generatorCommitSha: legacyGeneratorCommitSha,
        maxAutoApply: 2000,
      });
      assert.deepEqual(
        retained.cycle.bundle.changeTypeCounts,
        retained.manifest.changeTypeCounts
      );
      let retryCycle = await readCycle(stateRoot, cycleId);
      retryCycle = await transitionCycle({
        stateRoot,
        cycle: retryCycle,
        phase: "retryable",
        reason: "fixture-retained-bundle-retry",
        patch: { failure: { stage: "release-retryable", message: "fixture retained bundle retry" } },
      });
      return { retained, retryCycle };
    }

    function offlineResumeCollector(cycleId, counters) {
      return async (arguments_) => {
        counters.collector += 1;
        const resumed = await runSmokingpipesCollectOnlyV2({
          ...arguments_,
          cycleId,
          live: false,
          processDetail: async () => {
            counters.details += 1;
            throw new Error("retained bundle resume must not process details");
          },
        });
        assert.equal(resumed.status, "release-resume-required");
        assert.equal(resumed.networkAccessed, false);
        return resumed;
      };
    }

    const validRetainedId = "2030-01-09";
    const validRetained = await createRetainedBundleFixture({
      cycleId: validRetainedId,
      count: 1,
      legacyGeneratorCommitSha: "legacy-builder-valid-retained",
    });
    const validRetainedCounters = { collector: 0, details: 0, builder: 0, publisher: 0 };
    const validRetainedResult = await runSmokingpipesAutoPublishV2({
      stateRoot,
      runtimeRoot,
      cycleId: validRetainedId,
      skipSync: true,
      live: false,
      collector: offlineResumeCollector(validRetainedId, validRetainedCounters),
      bundleBuilder: async () => {
        validRetainedCounters.builder += 1;
        throw new Error("valid retained bundle must not rebuild");
      },
      publisher: async ({ bundleRoot }) => {
        validRetainedCounters.publisher += 1;
        assert.equal(bundleRoot, validRetained.retained.bundleRoot);
        return { status: "published", commitSha: "fixture-valid-retained-published", exitCode: 0 };
      },
    });
    assert.equal(validRetainedResult.status, "published");
    assert.deepEqual(validRetainedCounters, { collector: 1, details: 0, builder: 0, publisher: 1 });

    const semanticFailureId = "2030-01-10";
    await createRetainedBundleFixture({
      cycleId: semanticFailureId,
      count: 1,
      legacyGeneratorCommitSha: "legacy-builder-semantic-failure",
    });
    const semanticFailureCounters = { collector: 0, details: 0 };
    const semanticFailureResult = await runSmokingpipesAutoPublishV2({
      stateRoot,
      runtimeRoot,
      cycleId: semanticFailureId,
      skipSync: true,
      live: false,
      collector: offlineResumeCollector(semanticFailureId, semanticFailureCounters),
      publisher: async () => ({
        status: "release-retryable",
        failureStage: "public-validator",
        error: "fixture public validation failure",
        exitCode: 1,
      }),
    });
    assert.equal(semanticFailureResult.status, "release-retryable");
    assert.equal((await readCycle(stateRoot, semanticFailureId)).failure.stage, "public-validator");
    assert.deepEqual(semanticFailureCounters, { collector: 1, details: 0 });

    const pushAttempts = [];
    const retainedPublishRoot = path.join(
      stateRoot,
      (await readCycle(stateRoot, "2030-01-01")).bundle.path
    );
    const pushRace = await runSmokingpipesAutoPublishV2({
      stateRoot,
      runtimeRoot,
      cycleId: "2030-01-01",
      skipSync: true,
      live: false,
      collector: offlineResumeCollector("2030-01-01", { collector: 0, details: 0 }),
      publisher: async ({ bundleRoot, pushRetryAttempt }) => {
        assert.equal(bundleRoot, retainedPublishRoot);
        pushAttempts.push(pushRetryAttempt || 0);
        return pushAttempts.length === 1
          ? { status: "push-retryable", failureStage: "push-retryable", error: "non-fast-forward", exitCode: 3 }
          : { status: "published", commitSha: "fixture-git-race-published", publishedCount: publishBundle.manifest.actualAppliedCount, exitCode: 0 };
      },
    });
    assert.equal(pushRace.status, "published");
    assert.equal(pushRace.networkAccessed, false);
    assert.deepEqual(pushAttempts, [0, 1]);
    assert.equal((await readCycle(stateRoot, "2030-01-01")).phase, "done");

    const detailFailureId = "2030-01-03";
    const detailFailureList = path.join(temporaryRoot, "detail-failure-list.json");
    await writeJsonAtomic(detailFailureList, trustedSnapshot([listItem("910000")]));
    const failedDetailRun = await runSmokingpipesCollectOnlyV2({
      stateRoot,
      runtimeRoot,
      cycleId: detailFailureId,
      listInputPath: detailFailureList,
      detailLimit: 1,
      processDetail: async () => {
        throw new Error("fixture detail failure");
      },
    });
    assert.equal(failedDetailRun.status, "enriching-details");
    const failedDetailPath = path.join(stateRoot, "details", "910000.json");
    const failedDetail = await readJson(failedDetailPath);
    assert.equal(failedDetail.detailStatus, "blocked");
    const failedPaths = cyclePaths(stateRoot, detailFailureId);
    const retryState = await readJson(failedPaths.legacyProgressiveState);
    retryState.candidates[0].nextEligibleAt = new Date(0).toISOString();
    await writeJsonAtomic(failedPaths.legacyProgressiveState, retryState);
    const resumedDetailRun = await runSmokingpipesCollectOnlyV2({
      stateRoot,
      runtimeRoot,
      cycleId: detailFailureId,
      detailLimit: 1,
      processDetail: detailProcessor,
    });
    assert.equal(resumedDetailRun.status, "ready-to-bundle");
    assert.equal((await readJson(failedDetailPath)).detailStatus, "complete");
    assert.equal(resumedDetailRun.networkAccessed, false);

    const noChangeId = "2030-01-02";
    const { cycle: noChangeCycle } = await loadOrCreateCycle({ stateRoot, cycleId: noChangeId });
    const noChangePaths = cyclePaths(stateRoot, noChangeId);
    await writeJsonAtomic(noChangePaths.legacyProgressiveState, createProgressiveDailyState({ dailyRunId: noChangeId }));
    await writeJsonAtomic(noChangePaths.listManifest, {
      schemaVersion: "smokingpipes-list-manifest-v2",
      snapshotHash: "fixture-snapshot",
    });
    await transitionToReady({ stateRoot, cycleId: noChangeId });
    const noChange = await buildSmokingpipesReleaseBundleV2({
      stateRoot,
      cycleId: noChangeId,
      baselineRoot: runtimeRoot,
      baseMainSha: "fixture-base",
      generatorCommitSha: "fixture-generator",
    });
    assert.equal(noChange.status, "no-change");

    const publisherNoChangeId = "2030-01-08";
    const publisherNoChangeCycle = createCycle({ cycleId: publisherNoChangeId });
    publisherNoChangeCycle.phase = "ready";
    publisherNoChangeCycle.collection = {
      ...publisherNoChangeCycle.collection,
      observedCandidateCount: 1,
      completedDetailIds: ["900000"],
      pendingDetailIds: [],
    };
    await writeCycle(stateRoot, publisherNoChangeCycle);
    let noChangeNotificationCalls = 0;
    const publisherNoChange = await runSmokingpipesAutoPublishV2({
      stateRoot,
      runtimeRoot,
      cycleId: publisherNoChangeId,
      skipSync: true,
      collector: async () => ({
        status: "ready-to-bundle",
        cycle: await readCycle(stateRoot, publisherNoChangeId),
        networkAccessed: false,
      }),
      bundleBuilder: async () => ({
        status: "bundle-ready",
        bundleId: "publisher-no-change-bundle",
        bundleRoot: path.join(temporaryRoot, "publisher-no-change-bundle"),
        manifest: { actualAppliedCount: 1 },
        cycle: await readCycle(stateRoot, publisherNoChangeId),
      }),
      publisher: async () => ({ status: "no-change", bundleId: "publisher-no-change-bundle", publishedCount: 0 }),
      notificationsEnabled: true,
      notifier: async () => {
        noChangeNotificationCalls += 1;
        return { notificationSent: true, notificationReason: "fixture-sent" };
      },
    });
    assert.equal(publisherNoChange.status, "no-change");
    assert.equal(publisherNoChange.cycle.phase, "done");
    assert.equal(publisherNoChange.publishedCount, 0);
    assert.equal(noChangeNotificationCalls, 1);
    assert.equal(parseSmokingpipesPublisherResult(
      "SMOKINGPIPES_PUBLISHER_RESULT_JSON={\"status\":\"no-change\",\"bundleId\":\"fixture\"}"
    ).status, "no-change");

    const lockOne = await acquireOwnerTokenLock({ stateRoot, ownerToken: "fixture-owner" });
    const lockTwo = await acquireOwnerTokenLock({ stateRoot, ownerToken: "other-owner" });
    assert.equal(lockOne.acquired, true);
    assert.equal(lockTwo.acquired, false);
    await releaseOwnerTokenLock({ stateRoot, ownerToken: "fixture-owner" });

    const atomicTarget = path.join(stateRoot, "atomic", "value.json");
    await writeJsonAtomic(atomicTarget, { value: 1 });
    assert.deepEqual(await readJson(atomicTarget), { value: 1 });
    const invalid = createCycle({ cycleId: "2030-01-03" });
    await writeCycle(stateRoot, invalid);
    await assert.rejects(
      transitionCycle({ stateRoot, cycle: invalid, phase: "published", reason: "illegal" }),
      /illegal cycle transition/
    );

    // Legacy persisted phases migrate on read, then write only their canonical
    // V2 phase. Manual review remains a retryable cycle with its explicit
    // human-review requirement rather than a second persisted state machine.
    const legacyPhaseMappings = [
      ["new", "collecting"],
      ["collecting-list", "collecting"],
      ["list-ready", "collecting"],
      ["enriching-details", "details"],
      ["ready-to-bundle", "ready"],
      ["bundle-ready", "ready"],
      ["validating-release", "publishing"],
      ["published", "done"],
      ["no-change", "done"],
      ["collection-retryable", "retryable"],
      ["release-retryable", "retryable"],
      ["manual-review-required", "retryable"],
    ];
    for (const [legacyPhase, canonicalPhase] of legacyPhaseMappings) {
      const migrationStateRoot = path.join(temporaryRoot, "phase-migration", legacyPhase);
      const migrationCycle = createCycle({ cycleId: "2030-02-01" });
      migrationCycle.phase = legacyPhase;
      migrationCycle.history = [{ at: migrationCycle.updatedAt, phase: legacyPhase, reason: "legacy-fixture" }];
      const migrationPaths = cyclePaths(migrationStateRoot, migrationCycle.cycleId);
      await writeJsonAtomic(migrationPaths.cycle, migrationCycle);
      const migrated = await readCycle(migrationStateRoot, migrationCycle.cycleId);
      assert.equal(migrated.phase, canonicalPhase, legacyPhase);
      assert.equal(
        migrated.failure?.requiresManualReview === true,
        legacyPhase === "manual-review-required",
        legacyPhase
      );
      await writeCycle(migrationStateRoot, migrated);
      const persisted = await readJson(migrationPaths.cycle);
      assert.equal(persisted.phase, canonicalPhase, legacyPhase);
      assert.equal(
        persisted.failure?.requiresManualReview === true,
        legacyPhase === "manual-review-required",
        legacyPhase
      );
    }

    // A normal invocation on Aug 1 must resume the incomplete Jul 31 cycle
    // from latest.json and process only its pending details.
    const catchupId = "2026-07-31";
    const catchupListPath = path.join(temporaryRoot, "catchup-list.json");
    await writeJsonAtomic(catchupListPath, trustedSnapshot([listItem("920001"), listItem("920002")]));
    const catchupFirst = await runSmokingpipesCollectOnlyV2({
      stateRoot,
      runtimeRoot,
      cycleId: catchupId,
      listInputPath: catchupListPath,
      detailLimit: 1,
      processDetail: detailProcessor,
    });
    assert.equal(catchupFirst.status, "enriching-details");
    assert.equal(catchupFirst.cycle.collection.pendingDetailIds.length, 1);
    const catchupSecond = await runSmokingpipesAutoPublishV2({
      stateRoot,
      runtimeRoot,
      now: new Date("2026-08-01T02:00:00.000Z"),
      detailLimit: 1,
      noPublish: true,
      skipSync: true,
      processDetail: detailProcessor,
    });
    assert.equal(catchupSecond.cycleId, catchupId);
    assert.equal(catchupSecond.status, "bundle-ready");
    assert.equal(catchupSecond.networkAccessed, false);
    assert.equal(fs.existsSync(path.join(stateRoot, "cycles", "2026-08-01")), false);
    assert.equal(catchupSecond.cycle.collection.pendingDetailIds.length, 0);

    // A terminal cycle completed in Shanghai today remains the active no-op
    // cycle; it must not create a second Daily from the UTC date alone.
    await writeCycle(stateRoot, {
      ...catchupSecond.cycle,
      phase: "published",
      updatedAt: "2026-08-01T02:01:00.000Z",
      history: [...catchupSecond.cycle.history, { at: "2026-08-01T02:01:00.000Z", phase: "published", reason: "fixture-terminal" }],
    });
    const terminalResolution = await resolveActiveSmokingpipesCycle({
      stateRoot,
      now: new Date("2026-08-01T03:00:00.000Z"),
    });
    assert.equal(terminalResolution.cycleId, catchupId);
    assert.equal(terminalResolution.source, "same-day-terminal");
    const sameDayTerminal = await runSmokingpipesCollectOnlyV2({
      stateRoot,
      runtimeRoot,
      now: new Date("2026-08-01T03:00:00.000Z"),
      listInputPath: catchupListPath,
      detailLimit: 2,
      processDetail: detailProcessor,
    });
    assert.equal(sameDayTerminal.status, "same-day-complete");
    assert.equal(sameDayTerminal.cycle.cycleId, catchupId);

    const historicalPublishedStateRoot = path.join(temporaryRoot, "historical-published-same-day-state");
    const historicalPublishedCycle = createCycle({
      cycleId: "2026-08-28",
      now: "2026-08-28T00:00:00.000Z",
    });
    historicalPublishedCycle.phase = "done";
    historicalPublishedCycle.updatedAt = "2026-09-02T08:33:00.000Z";
    historicalPublishedCycle.release = {
      bundleId: "historical-published-bundle",
      commitSha: "historical-published-commit",
      publishedAt: "2026-09-02T08:33:00.000Z",
    };
    historicalPublishedCycle.history.push({
      at: historicalPublishedCycle.updatedAt,
      phase: "done",
      reason: "fixture-historical-published",
    });
    await writeCycle(historicalPublishedStateRoot, historicalPublishedCycle);
    const historicalSameDayResolution = await resolveActiveSmokingpipesCycle({
      stateRoot: historicalPublishedStateRoot,
      now: new Date("2026-09-02T10:30:00.000Z"),
    });
    assert.equal(historicalSameDayResolution.cycleId, "2026-08-28");
    assert.equal(historicalSameDayResolution.source, "same-day-terminal");
    let historicalCollectorCalls = 0;
    let historicalNotifierCalls = 0;
    const historicalSameDay = await runSmokingpipesAutoPublishV2({
      stateRoot: historicalPublishedStateRoot,
      runtimeRoot,
      now: new Date("2026-09-02T10:30:00.000Z"),
      skipSync: true,
      live: true,
      notificationsEnabled: true,
      collector: async () => {
        historicalCollectorCalls += 1;
        throw new Error("same-day terminal must not call the collector");
      },
      notifier: async () => {
        historicalNotifierCalls += 1;
        return { notificationSent: true, notificationReason: "fixture-sent" };
      },
    });
    assert.equal(historicalSameDay.status, "same-day-complete");
    assert.equal(historicalSameDay.networkAccessed, false);
    assert.equal(historicalCollectorCalls, 0);
    assert.equal(historicalNotifierCalls, 0);
    assert.equal(smokingpipesV2ExitCode(historicalSameDay.status), 0);
    assert.equal(fs.existsSync(path.join(historicalPublishedStateRoot, "cycles", "2026-09-02")), false);
    const historicalNextDayResolution = await resolveActiveSmokingpipesCycle({
      stateRoot: historicalPublishedStateRoot,
      now: new Date("2026-09-03T02:30:00.000Z"),
    });
    assert.equal(historicalNextDayResolution.cycleId, "2026-09-03");
    assert.equal(historicalNextDayResolution.source, "current-date");
    assert.equal(historicalNextDayResolution.cycle, null);
    const historicalNextDayRun = await runSmokingpipesCollectOnlyV2({
      stateRoot: historicalPublishedStateRoot,
      runtimeRoot,
      now: new Date("2026-09-03T02:30:00.000Z"),
      listInputPath: catchupListPath,
      detailLimit: 2,
      processDetail: detailProcessor,
    });
    assert.equal(historicalNextDayRun.cycle.cycleId, "2026-09-03");
    assert.equal(historicalNextDayRun.networkAccessed, false);

    const recoveryStateRoot = path.join(temporaryRoot, "pruned-completed-cycle-state");
    const prunedCycle = await writeCycle(recoveryStateRoot, {
      ...createCycle({ cycleId: "2026-10-23", now: "2026-10-23T00:00:00.000Z" }),
      phase: "done",
    });
    const recoveryNow = new Date("2026-11-24T02:30:00.000Z");
    const cleanup = await cleanupRetention({ stateRoot: recoveryStateRoot, now: +recoveryNow });
    assert.deepEqual(cleanup.removedCycles, []);
    const prunedPaths = cyclePaths(recoveryStateRoot, prunedCycle.cycleId);
    assert.equal(fs.existsSync(prunedPaths.cycle), true);
    await fs.promises.rm(prunedPaths.root, { recursive: true });
    const recoveryLatestPath = path.join(recoveryStateRoot, "latest.json");
    const staleIndex = await readJson(recoveryLatestPath);
    const recovery = await resolveActiveSmokingpipesCycle({ stateRoot: recoveryStateRoot, now: recoveryNow });
    assert.equal(recovery.cycleId, "2026-11-24");
    assert.deepEqual(recovery.prunedLatest, staleIndex);
    const recoveryRun = await runSmokingpipesAutoPublishV2({
      stateRoot: recoveryStateRoot,
      runtimeRoot,
      now: recoveryNow,
      skipSync: true,
      listInputPath: catchupListPath,
      detailLimit: 1,
      processDetail: detailProcessor,
      noPublish: true,
    });
    assert.equal(recoveryRun.cycleId, "2026-11-24");
    assert.equal(recoveryRun.networkAccessed, false);
    assert.equal((await readJson(recoveryLatestPath)).cycleId, recoveryRun.cycleId);
    const recoveryBackupRoot = path.join(recoveryStateRoot, "recovery");
    const [recoveryBackup] = await fs.promises.readdir(recoveryBackupRoot);
    assert.deepEqual(await readJson(path.join(recoveryBackupRoot, recoveryBackup)), staleIndex);

    await writeJsonAtomic(recoveryLatestPath, { ...staleIndex, phase: "details" });
    await assert.rejects(
      resolveActiveSmokingpipesCycle({ stateRoot: recoveryStateRoot, now: recoveryNow }),
      /latest\.json points to a missing cycle: 2026-10-23/
    );

    const noChangeSameDayStateRoot = path.join(temporaryRoot, "no-change-same-day-state");
    const noChangeSameDayCycle = createCycle({
      cycleId: "2026-08-29",
      now: "2026-08-29T00:00:00.000Z",
    });
    noChangeSameDayCycle.phase = "done";
    noChangeSameDayCycle.updatedAt = "2026-09-02T13:00:00.000Z";
    noChangeSameDayCycle.history.push({
      at: noChangeSameDayCycle.updatedAt,
      phase: "done",
      reason: "fixture-no-change",
    });
    await writeCycle(noChangeSameDayStateRoot, noChangeSameDayCycle);
    const noChangeSameDayResolution = await resolveActiveSmokingpipesCycle({
      stateRoot: noChangeSameDayStateRoot,
      now: new Date("2026-09-02T14:30:00.000Z"),
    });
    assert.equal(noChangeSameDayResolution.cycleId, "2026-08-29");
    assert.equal(noChangeSameDayResolution.source, "same-day-terminal");
    let noChangeCollectorCalls = 0;
    let noChangeNotifierCalls = 0;
    const noChangeSameDay = await runSmokingpipesAutoPublishV2({
      stateRoot: noChangeSameDayStateRoot,
      runtimeRoot,
      now: new Date("2026-09-02T14:30:00.000Z"),
      skipSync: true,
      notificationsEnabled: true,
      collector: async () => {
        noChangeCollectorCalls += 1;
        throw new Error("same-day no-change must not call the collector");
      },
      notifier: async () => {
        noChangeNotifierCalls += 1;
        return { notificationSent: true, notificationReason: "fixture-sent" };
      },
    });
    assert.equal(noChangeSameDay.status, "same-day-complete");
    assert.equal(noChangeSameDay.networkAccessed, false);
    assert.equal(noChangeCollectorCalls, 0);
    assert.equal(noChangeNotifierCalls, 0);

    const manualId = "2026-08-02";
    const manual = createCycle({ cycleId: manualId });
    manual.phase = "manual-review-required";
    manual.history.push({ at: manual.updatedAt, phase: manual.phase, reason: "fixture-manual" });
    await writeCycle(stateRoot, manual);
    const manualResult = await runSmokingpipesAutoPublishV2({
      stateRoot,
      runtimeRoot,
      now: new Date("2026-08-03T03:00:00.000Z"),
      skipSync: true,
      preflightOnly: true,
    });
    assert.equal(manualResult.status, "manual-review-required");
    assert.equal(fs.existsSync(path.join(stateRoot, "cycles", "2026-08-03")), false);
    const manualCli = spawnSync(process.execPath, [
      path.join(workspaceRoot, "scripts", "inventory", "smokingpipes-auto-publish-v2.mjs"),
      `--state-root=${stateRoot}`,
      `--runtime-root=${runtimeRoot}`,
      "--preflight-only=true",
      "--skip-sync=true",
    ], { encoding: "utf8", windowsHide: true });
    assert.equal(manualCli.status, 1);
    assert.match(manualCli.stdout, /manual-review-required/);

    const interruptedId = "2026-08-03";
    const { cycle: interruptedNew } = await loadOrCreateCycle({ stateRoot, cycleId: interruptedId });
    let interrupted = await transitionCycle({ stateRoot, cycle: interruptedNew, phase: "collecting-list", reason: "fixture" });
    interrupted = await transitionCycle({ stateRoot, cycle: interrupted, phase: "list-ready", reason: "fixture" });
    interrupted = await transitionCycle({ stateRoot, cycle: interrupted, phase: "ready-to-bundle", reason: "fixture" });
    interrupted = await transitionCycle({
      stateRoot,
      cycle: interrupted,
      phase: "bundle-ready",
      reason: "fixture",
      patch: { bundle: { bundleId: "retained-fixture-bundle", path: "cycles/2026-08-03/bundles/retained-fixture-bundle" } },
    });
    interrupted = await transitionCycle({ stateRoot, cycle: interrupted, phase: "validating-release", reason: "fixture" });
    const recovered = await runSmokingpipesAutoPublishV2({
      stateRoot,
      runtimeRoot,
      now: new Date("2026-08-04T03:00:00.000Z"),
      skipSync: true,
      preflightOnly: true,
    });
    assert.equal(recovered.status, "preflight-passed");
    assert.equal(recovered.cycle.cycleId, interruptedId);
    assert.equal(recovered.cycle.phase, "retryable");
    assert.equal(recovered.cycle.failure.stage, "interrupted-validating-release");
    assert.equal(recovered.networkAccessed, false);

    for (const status of [
      "published", "no-change", "same-day-complete", "enriching-details",
      "ready-to-bundle", "bundle-ready", "preflight-passed", "already-running",
    ]) {
      assert.equal(smokingpipesV2ExitCode(status), 0, status);
    }
    for (const status of [
      "collection-retryable", "release-retryable", "manual-review-required",
      "push-retryable", "publisher-output-invalid", "stale-lock-requires-manual-recovery",
      "bundle-validator-failed", "unknown-status",
    ]) {
      assert.equal(smokingpipesV2ExitCode(status), 1, status);
    }

    const notificationStateRoot = path.join(temporaryRoot, "notification-state");
    const notificationCycle = createCycle({ cycleId: "2026-08-04" });
    notificationCycle.phase = "manual-review-required";
    notificationCycle.collection = {
      ...notificationCycle.collection,
      observedCandidateCount: 211,
      completedDetailIds: ["1"],
      pendingDetailIds: ["3"],
      completedWithoutDetailCount: 3,
      quarantinedDetailIds: ["4"],
    };
    notificationCycle.history.push({ at: notificationCycle.updatedAt, phase: notificationCycle.phase, reason: "fixture-notification" });
    await writeCycle(notificationStateRoot, notificationCycle);
    let notificationCalls = 0;
    const notified = await runSmokingpipesAutoPublishV2({
      stateRoot: notificationStateRoot,
      runtimeRoot,
      skipSync: true,
      notificationsEnabled: true,
      notifier: async () => {
        notificationCalls += 1;
        return { notificationSent: true, notificationReason: "fixture-sent" };
      },
    });
    assert.equal(notified.status, "manual-review-required");
    assert.equal(notificationCalls, 1);
    assert.equal(notified.notificationFailed, false);
    const notificationFailure = await runSmokingpipesAutoPublishV2({
      stateRoot: notificationStateRoot,
      runtimeRoot,
      skipSync: true,
      notificationsEnabled: true,
      notifier: async () => { throw new Error("fixture PushDeer failure"); },
    });
    assert.equal(notificationFailure.status, "manual-review-required");
    assert.equal(notificationFailure.notificationFailed, true);
    assert.match(notificationFailure.notificationReason, /fixture PushDeer failure/);
    const sameDayNotificationStateRoot = path.join(temporaryRoot, "same-day-notification-state");
    const sameDayNotificationCycle = createCycle({ cycleId: "2030-01-12" });
    await writeCycle(sameDayNotificationStateRoot, sameDayNotificationCycle);
    let sameDayNotificationCalls = 0;
    const sameDayNotification = await runSmokingpipesAutoPublishV2({
      stateRoot: sameDayNotificationStateRoot,
      runtimeRoot,
      cycleId: sameDayNotificationCycle.cycleId,
      skipSync: true,
      notificationsEnabled: true,
      collector: async () => ({
        status: "same-day-complete",
        cycle: await readCycle(sameDayNotificationStateRoot, sameDayNotificationCycle.cycleId),
        networkAccessed: false,
      }),
      notifier: async () => {
        sameDayNotificationCalls += 1;
        return { notificationSent: true, notificationReason: "fixture-sent" };
      },
    });
    assert.equal(sameDayNotification.status, "same-day-complete");
    assert.equal(sameDayNotificationCalls, 0);
    const publishedNotificationStateRoot = path.join(temporaryRoot, "published-notification-state");
    const publishedNotificationCycle = createCycle({ cycleId: "2030-01-13" });
    publishedNotificationCycle.phase = "ready";
    publishedNotificationCycle.collection = {
      ...publishedNotificationCycle.collection,
      observedCandidateCount: 1,
      completedDetailIds: ["900000"],
      pendingDetailIds: [],
    };
    await writeCycle(publishedNotificationStateRoot, publishedNotificationCycle);
    let publishedNotificationCalls = 0;
    const publishedNotification = await runSmokingpipesAutoPublishV2({
      stateRoot: publishedNotificationStateRoot,
      runtimeRoot,
      cycleId: publishedNotificationCycle.cycleId,
      skipSync: true,
      notificationsEnabled: true,
      collector: async () => ({
        status: "ready-to-bundle",
        cycle: await readCycle(publishedNotificationStateRoot, publishedNotificationCycle.cycleId),
        networkAccessed: false,
      }),
      bundleBuilder: async () => ({
        status: "bundle-ready",
        bundleId: "published-notification-bundle",
        bundleRoot: path.join(temporaryRoot, "published-notification-bundle"),
        manifest: { actualAppliedCount: 1 },
        cycle: await readCycle(publishedNotificationStateRoot, publishedNotificationCycle.cycleId),
      }),
      publisher: async () => ({
        status: "published",
        bundleId: "published-notification-bundle",
        commitSha: "fixture-published-commit",
        publishedCount: 1,
      }),
      notifier: async () => {
        publishedNotificationCalls += 1;
        return { notificationSent: true, notificationReason: "fixture-sent" };
      },
    });
    assert.equal(publishedNotification.status, "published");
    assert.equal(publishedNotificationCalls, 1);
    const detailMessage = buildSmokingpipesV2Notification({
      status: "enriching-details",
      cycleId: notificationCycle.cycleId,
      cycle: notificationCycle,
      networkAccessed: false,
    }).body;
    assert.match(detailMessage, /实际详情完成: 1/);
    assert.match(detailMessage, /无需抓详情的状态变更: 3/);
    assert.match(detailMessage, /待处理详情: 1/);
    assert.match(detailMessage, /隔离: 1/);
    assert.doesNotMatch(detailMessage, /已完成详情/);
    assert.match(detailMessage, /下一窗口/);
    const publishedMessage = buildSmokingpipesV2Notification({
      status: "published",
      cycleId: notificationCycle.cycleId,
      cycle: {
        ...notificationCycle,
        collection: {
          ...notificationCycle.collection,
          duplicateHandling: {
            total: 5244,
            isolatedDuplicateCount: 2,
          },
        },
        bundle: {
          changeTypeCounts: {
            "new-product": 120,
            "price-change": 10,
            "explicit-out-of-stock": 649,
            reappeared: 57,
          },
        },
      },
      changeTypeCounts: {},
    }).body;
    assert.match(publishedMessage, /新增: 120/);
    assert.match(publishedMessage, /改价: 10/);
    assert.match(publishedMessage, /下架: 649/);
    assert.match(publishedMessage, /恢复库存: 57/);
    assert.doesNotMatch(publishedMessage, /变更类型: \{\}/);
    assert.match(publishedMessage, /List: 5244/);
    assert.match(publishedMessage, /Isolated: 2/);
    const duplicateGateBlockedMessage = buildSmokingpipesV2Notification({
      status: "collection-retryable",
      cycleId: notificationCycle.cycleId,
      cycle: {
        ...notificationCycle,
        collection: {
          ...notificationCycle.collection,
          duplicateHandling: {
            duplicateIds: 100,
            duplicateRatio: 100 / 5244,
            blockedDuplicateCount: 100,
          },
        },
        failure: { stage: "list", message: "duplicate fixture" },
      },
    }).body;
    assert.match(duplicateGateBlockedMessage, /Duplicate gate blocked/);
    assert.match(duplicateGateBlockedMessage, /duplicateIds: 100/);
    assert.match(duplicateGateBlockedMessage, /List: 未通过采集完整性检查/);
    assert.match(duplicateGateBlockedMessage, /Bundle: 未生成/);
    assert.doesNotMatch(duplicateGateBlockedMessage, /Bundle: 已保留/);
    const retainedListDiffNotification = buildSmokingpipesV2Notification({
      status: "collection-retryable",
      cycleId: notificationCycle.cycleId,
      cycle: {
        ...notificationCycle,
        phase: "retryable",
        failure: {
          stage: "list-diff",
          message: "fallback list-diff fixture",
          fatalWarnings: ["Current list is 20.00% of historical available inventory; minimum is 50%."],
          applyBlockedReasons: ["fatal safety warnings are present"],
        },
      },
    });
    assert.match(retainedListDiffNotification.title, /Smokingpipes V2｜List 已保留 \/ Diff 待处理/);
    const retainedListDiffMessage = retainedListDiffNotification.body;
    assert.match(retainedListDiffMessage, /List: 已保留/);
    assert.match(retainedListDiffMessage, /Diff: 已保留/);
    assert.match(retainedListDiffMessage, /Bundle: 未生成/);
    assert.match(retainedListDiffMessage, /Production: 未写入/);
    assert.match(retainedListDiffMessage, /Current list is 20\.00% of historical available inventory/);
    assert.match(retainedListDiffMessage, /下一窗口: 使用已保存 List\/Diff；不重新访问 Smokingpipes。/);

    // Publisher E2E: a bundle can own many output files while only the files
    // whose content changed are staged. The final V2 validator runs once,
    // empty staged diffs block, and injected unexpected staging is rejected
    // and cleaned from the temporary release clone.
    const subsetRoot = path.join(temporaryRoot, "publisher-subset");
    const subsetSource = path.join(subsetRoot, "source");
    const subsetBare = path.join(subsetRoot, "origin.git");
    const subsetRelease = path.join(subsetRoot, "release");
    const subsetBundleRoot = path.join(subsetRoot, "bundle");
    const fakeRuntimeRoot = path.join(subsetRoot, "runtime");
    const subsetStateRoot = path.join(subsetRoot, "state");
    const ownedFiles = [
      "data/products/smokingpipes-products.json",
      "data/products/unified-products-staging.json",
      "data/generated/public-products/catalog.json",
      "data/generated/public-products/filters.json",
      "data/generated/public-products/brands.json",
      "data/generated/public-products/detail-lookup.json",
      "data/generated/public-products/recent-new.json",
      "data/generated/public-products/manifest.json",
    ];
    const baselineOutputs = Object.fromEntries(ownedFiles.map((file) => [file, { file, version: "baseline" }]));
    for (const [file, value] of Object.entries(baselineOutputs)) {
      await writeJsonAtomic(path.join(subsetSource, file), value);
    }
    await writeText(subsetSource, "scripts/validate-public-product-indexes-v1.mjs", [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'import { execFileSync } from "node:child_process";',
      'if (process.env.SMOKINGPIPES_TEST_STAGE_UNEXPECTED === "1") {',
      '  const root = process.env.SMOKINGPIPES_TEST_RELEASE_ROOT;',
      '  fs.writeFileSync(path.join(root, "unexpected.txt"), "unexpected\\n");',
      '  execFileSync("git", ["-C", root, "add", "--", "unexpected.txt"]);',
      '}',
    ].join("\n"));
    await writeText(subsetSource, "scripts/test-public-products-inventory-default-v1.mjs", "process.exit(0);\n");
    await writeText(subsetSource, "package.json", JSON.stringify({ private: true, type: "module", scripts: { build: "node -e \"process.exit(0)\"" } }));
    git(temporaryRoot, ["init", "--initial-branch=main", subsetSource]);
    git(subsetSource, ["config", "user.email", "fixture@example.invalid"]);
    git(subsetSource, ["config", "user.name", "Fixture"]);
    git(subsetSource, ["add", "--", "."]);
    git(subsetSource, ["commit", "-m", "subset baseline"]);
    const subsetBaseSha = git(subsetSource, ["rev-parse", "HEAD"]);
    execFileSync("git", ["clone", "--bare", subsetSource, subsetBare], { stdio: "ignore" });
    execFileSync("git", ["clone", subsetBare, subsetRelease], { stdio: "ignore" });
    git(subsetRelease, ["config", "user.email", "fixture@example.invalid"]);
    git(subsetRelease, ["config", "user.name", "Fixture"]);
    await writeText(fakeRuntimeRoot, "scripts/inventory/validate-smokingpipes-release-bundle-v2.mjs", [
      'import fs from "node:fs";',
      'if (process.env.SMOKINGPIPES_TEST_VALIDATOR_COUNT_PATH) {',
      '  fs.appendFileSync(process.env.SMOKINGPIPES_TEST_VALIDATOR_COUNT_PATH, "validated\\n");',
      '}',
    ].join("\n"));
    await writeText(fakeRuntimeRoot, "scripts/inventory/smokingpipes-build-release-bundle-v2.mjs", [
      'import fs from "node:fs";',
      'const bundleRoot = process.env.SMOKINGPIPES_TEST_BUNDLE_ROOT;',
      'if (!bundleRoot) throw new Error("SMOKINGPIPES_TEST_BUNDLE_ROOT is required");',
      'if (process.env.SMOKINGPIPES_TEST_BUILDER_COUNT_PATH) {',
      '  const maxAutoApply = process.argv.find((arg) => arg.startsWith("--max-auto-apply="));',
      '  fs.appendFileSync(process.env.SMOKINGPIPES_TEST_BUILDER_COUNT_PATH, maxAutoApply + "\\n");',
      '}',
      'console.log(JSON.stringify({ status: "bundle-ready", bundleRoot }));',
    ].join("\n"));

    async function writeFixtureBundle(bundleRoot, outputValues, baseMainSha, bundleId, maxAutoApply = 2000) {
      for (const [file, value] of Object.entries(outputValues)) {
        const target = path.join(bundleRoot, "outputs", file);
        await writeJsonAtomic(target, value);
      }
      await writeJsonAtomic(path.join(bundleRoot, "manifest.json"), {
        bundleId,
        baseMainSha,
        actualAppliedCount: 2,
        maxAutoApply,
        outputFiles: Object.keys(outputValues).sort(),
      });
      return Object.keys(outputValues).sort();
    }

    const changedFiles = ownedFiles.slice(0, 2);
    const subsetOutputs = structuredClone(baselineOutputs);
    for (const file of changedFiles) subsetOutputs[file] = { file, version: "changed" };
    await writeFixtureBundle(subsetBundleRoot, subsetOutputs, subsetBaseSha, "subset-bundle");
    const subsetValidatorCountPath = path.join(subsetRoot, "validator-count.log");
    const subsetBuilderCountPath = path.join(subsetRoot, "builder-count.log");
    const subsetPublish = runPublisher([
      "-StateRoot", subsetStateRoot,
      "-CycleId", "2030-02-01",
      "-BundleRoot", subsetBundleRoot,
      "-ReleaseRoot", subsetRelease,
      "-RuntimeRoot", fakeRuntimeRoot,
    ], { env: {
      SMOKINGPIPES_TEST_BUNDLE_ROOT: subsetBundleRoot,
      SMOKINGPIPES_TEST_VALIDATOR_COUNT_PATH: subsetValidatorCountPath,
      SMOKINGPIPES_TEST_BUILDER_COUNT_PATH: subsetBuilderCountPath,
    } });
    assert.equal(subsetPublish.status, 0, `${subsetPublish.stdout}\n${subsetPublish.stderr}`);
    const subsetPayload = lastJson(subsetPublish.stdout);
    assert.equal(subsetPayload.status, "published");
    assert.equal(Array.isArray(subsetPayload.stagedFiles), true, JSON.stringify(subsetPayload));
    assert.deepEqual([...subsetPayload.stagedFiles].sort(), [...changedFiles].sort());
    assert.deepEqual((await fs.promises.readFile(subsetValidatorCountPath, "utf8")).trim().split(/\r?\n/), ["validated"]);
    assert.equal(fs.existsSync(subsetBuilderCountPath), false, "matching baseMainSha must not rebuild the Bundle");
    for (const [file, expectedValue] of Object.entries(subsetOutputs)) {
      assert.deepEqual(await readJson(path.join(subsetRelease, file)), expectedValue, file);
    }
    assert.equal(git(subsetRelease, ["status", "--short"]), "");

    const emptyBundleRoot = path.join(subsetRoot, "empty-bundle");
    await writeFixtureBundle(
      emptyBundleRoot,
      subsetOutputs,
      git(subsetRelease, ["rev-parse", "origin/main"]),
      "empty-bundle"
    );
    const emptyPublish = runPublisher([
      "-StateRoot", subsetStateRoot,
      "-CycleId", "2030-02-02",
      "-BundleRoot", emptyBundleRoot,
      "-ReleaseRoot", subsetRelease,
      "-RuntimeRoot", fakeRuntimeRoot,
    ], { env: { SMOKINGPIPES_TEST_BUNDLE_ROOT: emptyBundleRoot } });
    assert.notEqual(emptyPublish.status, 0);
    assert.match(`${emptyPublish.stdout}\n${emptyPublish.stderr}`, /bundle has no staged product change/);
    assert.equal(git(subsetRelease, ["status", "--short"]), "");

    const unexpectedBundleRoot = path.join(subsetRoot, "unexpected-bundle");
    const unexpectedOutputs = structuredClone(subsetOutputs);
    for (const file of changedFiles) unexpectedOutputs[file] = { file, version: "changed-again" };
    await writeFixtureBundle(
      unexpectedBundleRoot,
      unexpectedOutputs,
      git(subsetRelease, ["rev-parse", "origin/main"]),
      "unexpected-bundle"
    );
    const unexpectedPublish = runPublisher([
      "-StateRoot", subsetStateRoot,
      "-CycleId", "2030-02-03",
      "-BundleRoot", unexpectedBundleRoot,
      "-ReleaseRoot", subsetRelease,
      "-RuntimeRoot", fakeRuntimeRoot,
    ], {
      env: {
        SMOKINGPIPES_TEST_BUNDLE_ROOT: unexpectedBundleRoot,
        SMOKINGPIPES_TEST_STAGE_UNEXPECTED: "1",
        SMOKINGPIPES_TEST_RELEASE_ROOT: subsetRelease,
      },
    });
    assert.notEqual(unexpectedPublish.status, 0);
    assert.match(`${unexpectedPublish.stdout}\n${unexpectedPublish.stderr}`, /staged file whitelist mismatch; unexpected=unexpected.txt/);
    assert.equal(git(subsetRelease, ["status", "--short"]), "");

    // A base mismatch is a rebuild trigger rather than stale-base. The
    // Publisher rebuilds exactly once against origin/main and then publishes.
    git(subsetSource, ["remote", "add", "origin", subsetBare]);
    git(subsetSource, ["fetch", "origin"]);
    git(subsetSource, ["merge", "--ff-only", "origin/main"]);
    await writeText(subsetSource, "README.md", "latest main B\n");
    git(subsetSource, ["add", "--", "README.md"]);
    git(subsetSource, ["commit", "-m", "fixture: latest-main B"]);
    git(subsetSource, ["push", "origin", "HEAD:main"]);
    const mismatchInputBundleRoot = path.join(subsetRoot, "mismatch-input-bundle");
    const mismatchRebuiltBundleRoot = path.join(subsetRoot, "mismatch-rebuilt-bundle");
    const mismatchOutputs = structuredClone(subsetOutputs);
    for (const file of changedFiles) mismatchOutputs[file] = { file, version: "rebuilt-after-main-B" };
    await writeFixtureBundle(mismatchInputBundleRoot, subsetOutputs, subsetBaseSha, "mismatch-input-bundle", 3233);
    await writeFixtureBundle(
      mismatchRebuiltBundleRoot,
      mismatchOutputs,
      git(subsetSource, ["rev-parse", "HEAD"]),
      "mismatch-rebuilt-bundle",
      3233
    );
    const mismatchPublish = runPublisher([
      "-StateRoot", subsetStateRoot,
      "-CycleId", "2030-02-04",
      "-BundleRoot", mismatchInputBundleRoot,
      "-ReleaseRoot", subsetRelease,
      "-RuntimeRoot", fakeRuntimeRoot,
    ], { env: {
      SMOKINGPIPES_TEST_BUNDLE_ROOT: mismatchRebuiltBundleRoot,
      SMOKINGPIPES_TEST_BUILDER_COUNT_PATH: subsetBuilderCountPath,
    } });
    assert.equal(mismatchPublish.status, 0, `${mismatchPublish.stdout}\n${mismatchPublish.stderr}`);
    assert.equal(lastJson(mismatchPublish.stdout).status, "published");
    assert.deepEqual(
      (await fs.promises.readFile(subsetBuilderCountPath, "utf8")).trim().split(/\r?\n/),
      ["--max-auto-apply=3233"]
    );

    // Release fetch uses the existing Invoke-Git path for every attempt. Two
    // transient local failures must recover on the third attempt, while three
    // failures preserve the Bundle and return the ordinary retryable result.
    const fetchRetryRoot = path.join(temporaryRoot, "publisher-fetch-retry");
    const fetchRetrySuccessRelease = path.join(fetchRetryRoot, "release-success");
    const fetchRetryFailureRelease = path.join(fetchRetryRoot, "release-failure");
    execFileSync("git", ["clone", subsetBare, fetchRetrySuccessRelease], { stdio: "ignore" });
    git(fetchRetrySuccessRelease, ["config", "user.email", "fixture@example.invalid"]);
    git(fetchRetrySuccessRelease, ["config", "user.name", "Fixture"]);
    const fetchRetryOutputs = structuredClone(mismatchOutputs);
    for (const file of changedFiles) fetchRetryOutputs[file] = { file, version: "fetch-retry-success" };
    const fetchRetrySuccessBundle = path.join(fetchRetryRoot, "bundle-success");
    await writeFixtureBundle(
      fetchRetrySuccessBundle,
      fetchRetryOutputs,
      git(fetchRetrySuccessRelease, ["rev-parse", "origin/main"]),
      "fetch-retry-success"
    );
    const fetchRetrySuccessShim = await createFetchRetryGitShim(
      path.join(fetchRetryRoot, "success-shim"),
      2
    );
    const fetchRetrySuccess = runPublisher([
      "-StateRoot", subsetStateRoot,
      "-CycleId", "2030-02-05",
      "-BundleRoot", fetchRetrySuccessBundle,
      "-ReleaseRoot", fetchRetrySuccessRelease,
      "-RuntimeRoot", fakeRuntimeRoot,
    ], { env: {
      PATH: `${fetchRetrySuccessShim.shimRoot}${path.delimiter}${process.env.PATH}`,
      SMOKINGPIPES_TEST_FETCH_COUNTER: fetchRetrySuccessShim.countPath,
      SMOKINGPIPES_TEST_BUNDLE_ROOT: fetchRetrySuccessBundle,
    } });
    assert.equal(fetchRetrySuccess.status, 0, `${fetchRetrySuccess.stdout}\n${fetchRetrySuccess.stderr}`);
    assert.equal(lastJson(fetchRetrySuccess.stdout).status, "published");
    assert.equal((await fs.promises.readFile(fetchRetrySuccessShim.countPath, "utf8")).trim(), "3");
    assert.equal(git(fetchRetrySuccessRelease, ["status", "--short"]), "");

    execFileSync("git", ["clone", subsetBare, fetchRetryFailureRelease], { stdio: "ignore" });
    git(fetchRetryFailureRelease, ["config", "user.email", "fixture@example.invalid"]);
    git(fetchRetryFailureRelease, ["config", "user.name", "Fixture"]);
    const fetchRetryFailureBundle = path.join(fetchRetryRoot, "bundle-failure");
    await writeFixtureBundle(
      fetchRetryFailureBundle,
      fetchRetryOutputs,
      git(fetchRetryFailureRelease, ["rev-parse", "origin/main"]),
      "fetch-retry-failure"
    );
    const fetchRetryFailureShim = await createFetchRetryGitShim(
      path.join(fetchRetryRoot, "failure-shim"),
      3
    );
    const fetchRetryFailure = runPublisher([
      "-StateRoot", subsetStateRoot,
      "-CycleId", "2030-02-06",
      "-BundleRoot", fetchRetryFailureBundle,
      "-ReleaseRoot", fetchRetryFailureRelease,
      "-RuntimeRoot", fakeRuntimeRoot,
    ], { env: {
      PATH: `${fetchRetryFailureShim.shimRoot}${path.delimiter}${process.env.PATH}`,
      SMOKINGPIPES_TEST_FETCH_COUNTER: fetchRetryFailureShim.countPath,
      SMOKINGPIPES_TEST_BUNDLE_ROOT: fetchRetryFailureBundle,
    } });
    assert.notEqual(fetchRetryFailure.status, 0);
    const fetchRetryFailurePayload = lastJson(fetchRetryFailure.stdout);
    assert.equal(fetchRetryFailurePayload.status, "release-retryable");
    assert.equal(fetchRetryFailurePayload.failureStage, "release-retryable");
    assert.equal(fetchRetryFailurePayload.sourceNetworkAccessed, false);
    assert.match(fetchRetryFailurePayload.error, /gitExitCode=128/);
    assert.match(fetchRetryFailurePayload.error, /fixture fetch failure 3/);
    assert.equal((await fs.promises.readFile(fetchRetryFailureShim.countPath, "utf8")).trim(), "3");
    assert.equal(fs.existsSync(fetchRetryFailureBundle), true);
    assert.equal(git(fetchRetryFailureRelease, ["status", "--short"]), "");

    // The Publisher must run real project gates from ReleaseRoot.  This
    // reproduces the production defect by giving the caller Runtime a broken
    // manifest while the Release clone receives a valid Bundle.
    const releaseCwdRoot = path.join(temporaryRoot, "publisher-release-cwd");
    const releaseCwdSource = path.join(releaseCwdRoot, "source");
    const releaseCwdBare = path.join(releaseCwdRoot, "origin.git");
    const releaseCwdInvalidBare = path.join(releaseCwdRoot, "invalid-origin.git");
    const releaseCwdRelease = path.join(releaseCwdRoot, "release");
    const releaseCwdInvalidRelease = path.join(releaseCwdRoot, "release-invalid");
    const releaseCwdRuntime = path.join(releaseCwdRoot, "runtime-caller");
    const releaseCwdState = path.join(releaseCwdRoot, "state");
    await fs.promises.mkdir(releaseCwdRuntime, { recursive: true });
    await writeJsonAtomic(path.join(releaseCwdRuntime, "data", "products", "unified-products-staging.json"), []);
    await writeJsonAtomic(path.join(releaseCwdRuntime, "data", "generated", "public-products", "manifest.json"), {
      generatorVersion: "runtime-fixture-is-deliberately-invalid",
    });
    execFileSync("git", ["clone", workspaceRoot, releaseCwdSource], { stdio: "ignore" });
    git(releaseCwdSource, ["checkout", "-B", "main", "HEAD"]);
    git(releaseCwdSource, ["config", "user.email", "fixture@example.invalid"]);
    git(releaseCwdSource, ["config", "user.name", "Fixture"]);
    const releaseCwdBaseSha = git(releaseCwdSource, ["rev-parse", "HEAD"]);
    execFileSync("git", ["clone", "--bare", releaseCwdSource, releaseCwdBare], { stdio: "ignore" });
    execFileSync("git", ["clone", "--bare", releaseCwdSource, releaseCwdInvalidBare], { stdio: "ignore" });
    execFileSync("git", ["clone", releaseCwdBare, releaseCwdRelease], { stdio: "ignore" });
    execFileSync("git", ["clone", releaseCwdInvalidBare, releaseCwdInvalidRelease], { stdio: "ignore" });
    for (const releaseFixture of [releaseCwdRelease, releaseCwdInvalidRelease]) {
      git(releaseFixture, ["checkout", "main"]);
      git(releaseFixture, ["config", "user.email", "fixture@example.invalid"]);
      git(releaseFixture, ["config", "user.name", "Fixture"]);
    }
    // Collection begins against A. Before the Publisher starts, a Danish-only
    // B reaches origin/main. The Publisher must rebuild against B rather than
    // reject the finished Smokingpipes change set as stale.
    const danishBPath = path.join(releaseCwdSource, "data", "products", "danish-products.json");
    const danishBProducts = await readJson(danishBPath);
    const danishBIndex = danishBProducts.findIndex((product) => product?.id != null);
    assert.notEqual(danishBIndex, -1);
    const danishBId = String(danishBProducts[danishBIndex].id);
    const danishBName = `${danishBProducts[danishBIndex].name} [latest-main-B]`;
    danishBProducts[danishBIndex] = { ...danishBProducts[danishBIndex], name: danishBName };
    await writeJsonAtomic(danishBPath, danishBProducts);
    git(releaseCwdSource, ["add", "--", "data/products/danish-products.json"]);
    git(releaseCwdSource, ["commit", "-m", "fixture: Danish latest-main B"]);
    git(releaseCwdSource, ["remote", "set-url", "origin", releaseCwdBare]);
    git(releaseCwdSource, ["push", "origin", "HEAD:main"]);
    const releaseCwdLatestMainSha = git(releaseCwdSource, ["rev-parse", "HEAD"]);
    assert.notEqual(releaseCwdLatestMainSha, releaseCwdBaseSha);
    // Turbopack rejects a node_modules junction that points outside the
    // project root, so the successful Production-gate fixture installs from
    // the local cache in strict offline mode.
    const npmCiCommand = process.platform === "win32"
      ? { command: "cmd.exe", arguments_: ["/d", "/s", "/c", "npm.cmd ci --offline"] }
      : { command: "npm", arguments_: ["ci", "--offline"] };
    execFileSync(npmCiCommand.command, npmCiCommand.arguments_, {
      cwd: releaseCwdRelease,
      stdio: "ignore",
      windowsHide: true,
    });
    await fs.promises.symlink(
      path.join(workspaceRoot, "node_modules"),
      path.join(releaseCwdInvalidRelease, "node_modules"),
      process.platform === "win32" ? "junction" : "dir"
    );
    const releaseCwdCycleId = "2030-03-01";
    const releaseCwdList = path.join(releaseCwdRoot, "list.json");
    await writeJsonAtomic(releaseCwdList, trustedSnapshot([listItem("940000")]));
    const releaseCwdCollected = await runSmokingpipesCollectOnlyV2({
      stateRoot: releaseCwdState,
      runtimeRoot,
      cycleId: releaseCwdCycleId,
      listInputPath: releaseCwdList,
      detailLimit: 1,
      processDetail: detailProcessor,
    });
    assert.equal(releaseCwdCollected.status, "ready-to-bundle");
    const releaseCwdBundle = await buildSmokingpipesReleaseBundleV2({
      stateRoot: releaseCwdState,
      cycleId: releaseCwdCycleId,
      runtimeRoot: workspaceRoot,
      baseMainSha: releaseCwdBaseSha,
      generatorCommitSha: releaseCwdBaseSha,
      maxAutoApply: 2000,
    });
    const callerCwdBeforePublisher = process.cwd();
    const releaseCwdPublish = runPublisher([
      "-StateRoot", releaseCwdState,
      "-CycleId", releaseCwdCycleId,
      "-BundleRoot", releaseCwdBundle.bundleRoot,
      "-ReleaseRoot", releaseCwdRelease,
      "-RuntimeRoot", workspaceRoot,
    ], { cwd: releaseCwdRuntime });
    assert.equal(releaseCwdPublish.status, 0, `${releaseCwdPublish.stdout}\n${releaseCwdPublish.stderr}`);
    assert.equal(lastJson(releaseCwdPublish.stdout).status, "published");
    assert.equal(process.cwd(), callerCwdBeforePublisher);
    assert.equal(git(releaseCwdRelease, ["status", "--short"]), "");
    git(releaseCwdRelease, ["merge-base", "--is-ancestor", releaseCwdLatestMainSha, "HEAD"]);
    const releaseDanishB = (await readJson(path.join(releaseCwdRelease, "data", "products", "danish-products.json")))
      .find((product) => String(product?.id) === danishBId);
    assert.equal(releaseDanishB?.name, danishBName);
    const releaseUnifiedB = await readJson(path.join(releaseCwdRelease, "data", "products", "unified-products-staging.json"));
    assert.equal(
      releaseUnifiedB.find((product) => product.id === `danish-${danishBId}`)?.displayNameEn,
      danishBName
    );

    // Structural-only keeps all real public-index integrity checks while
    // deliberately ignoring legacy manifest hash eligibility. Normal mode
    // still rejects those bad hashes, and a structural defect still fails.
    const releaseValidator = path.join(workspaceRoot, "scripts", "validate-public-product-indexes-v1.mjs");
    const releaseManifestPath = path.join(releaseCwdRelease, "data", "generated", "public-products", "manifest.json");
    const releaseManifest = await readJson(releaseManifestPath);
    releaseManifest.fileHashes = {
      "data/generated/public-products/catalog.json": "deadbeef",
    };
    releaseManifest.inputHashes = { ...(releaseManifest.inputHashes || {}), staging: "deadbeef" };
    await writeJsonAtomic(releaseManifestPath, releaseManifest);
    const normalHashGate = spawnSync(process.execPath, [releaseValidator], {
      cwd: releaseCwdRelease,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.notEqual(normalHashGate.status, 0);
    assert.match(`${normalHashGate.stdout}\n${normalHashGate.stderr}`, /Manifest (file |staging )?hash mismatch/i);
    const structuralHashGate = spawnSync(process.execPath, [releaseValidator, "--structural-only=true"], {
      cwd: releaseCwdRelease,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(structuralHashGate.status, 0, `${structuralHashGate.stdout}\n${structuralHashGate.stderr}`);
    const structuralCatalogPath = path.join(releaseCwdRelease, "data", "generated", "public-products", "catalog.json");
    const structuralCatalog = await readJson(structuralCatalogPath);
    structuralCatalog.products = [];
    await writeJsonAtomic(structuralCatalogPath, structuralCatalog);
    const structuralFailure = spawnSync(process.execPath, [releaseValidator, "--structural-only=true"], {
      cwd: releaseCwdRelease,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.notEqual(structuralFailure.status, 0);
    assert.match(`${structuralFailure.stdout}\n${structuralFailure.stderr}`, /Catalog count mismatch|catalog\.json cannot be exactly rebuilt/i);

    const invalidReleaseCwdBundleRoot = path.join(releaseCwdRoot, "invalid-public-validator-bundle");
    await fs.promises.cp(releaseCwdBundle.bundleRoot, invalidReleaseCwdBundleRoot, { recursive: true });
    const invalidCatalogPath = path.join(
      invalidReleaseCwdBundleRoot,
      "outputs",
      "data",
      "generated",
      "public-products",
      "catalog.json"
    );
    const invalidCatalog = await readJson(invalidCatalogPath);
    invalidCatalog.products[0] = {
      ...invalidCatalog.products[0],
      title: "runtime-cwd-regression-mismatch",
    };
    await writeJsonAtomic(invalidCatalogPath, invalidCatalog);
    const releaseCwdInvalidRuntime = path.join(releaseCwdRoot, "runtime-invalid-builder");
    await writeText(releaseCwdInvalidRuntime, "scripts/inventory/smokingpipes-build-release-bundle-v2.mjs", [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'export const SMOKINGPIPES_BUNDLE_SCHEMA_V2 = "smokingpipes-release-bundle-v2";',
      'export function readJsonAtGitRef({ runtimeRoot, relativePath }) { return JSON.parse(fs.readFileSync(path.join(runtimeRoot, relativePath), "utf8")); }',
      'console.log(JSON.stringify({ status: "bundle-ready", bundleRoot: process.env.SMOKINGPIPES_TEST_BUNDLE_ROOT }));',
      "",
    ].join("\n"));
    await writeText(
      releaseCwdInvalidRuntime,
      "scripts/inventory/smokingpipes-cycle-store-v2.mjs",
      await fs.promises.readFile(path.join(workspaceRoot, "scripts", "inventory", "smokingpipes-cycle-store-v2.mjs"), "utf8")
    );
    await writeText(
      releaseCwdInvalidRuntime,
      "scripts/inventory/validate-smokingpipes-release-bundle-v2.mjs",
      await fs.promises.readFile(path.join(workspaceRoot, "scripts", "inventory", "validate-smokingpipes-release-bundle-v2.mjs"), "utf8")
    );
    const releaseCwdPublicValidatorFailure = runPublisher([
      "-StateRoot", releaseCwdState,
      "-CycleId", "2030-03-02",
      "-BundleRoot", invalidReleaseCwdBundleRoot,
      "-ReleaseRoot", releaseCwdInvalidRelease,
      "-RuntimeRoot", releaseCwdInvalidRuntime,
    ], {
      cwd: releaseCwdRuntime,
      env: { SMOKINGPIPES_TEST_BUNDLE_ROOT: invalidReleaseCwdBundleRoot },
    });
    assert.notEqual(releaseCwdPublicValidatorFailure.status, 0);
    const publicValidatorFailureResult = lastJson(releaseCwdPublicValidatorFailure.stdout);
    assert.equal(
      publicValidatorFailureResult.failureStage,
      "public-validator",
      JSON.stringify(publicValidatorFailureResult)
    );
    assert.equal(git(releaseCwdInvalidRelease, ["status", "--short"]), "");

    const autoPublishScript = await fs.promises.readFile(
      path.join(workspaceRoot, "scripts", "inventory", "run-smokingpipes-auto-publish.ps1"),
      "utf8"
    );
    assert.equal(autoPublishScript.includes("test-inventory-runner-v1.mjs"), false);
    assert.match(autoPublishScript, /--timeout-seconds=\$DailyTimeoutSeconds/);
    assert.match(autoPublishScript, /& \$nodeCommand\.Source @arguments 2>&1 \| ForEach-Object/);
    console.log("Smokingpipes V2 pipeline E2E passed");
  } finally {
    await fs.promises.rm(temporaryRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
