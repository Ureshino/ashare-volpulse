export {
  compareSemver,
  isNewerVersion,
  isSafeExternalHttpsUrl,
  parseGitHubRelease,
  parseSemver,
  parseSha256Sums,
  resolvePlatformStrategy,
  selectReleaseAsset,
} from './releaseUtils';
export {
  ResumableDownloadTask,
  computeFileSha256,
  getDownloadPaths,
  inspectCachedDownload,
  parseContentRange,
  readDownloadMeta,
  writeDownloadMeta,
} from './resumableDownloader';
export { UpdateService, type UpdateServiceOptions } from './updateService';
export {
  buildWindowsSwapCommand,
  buildWindowsSwapScript,
  checkWindowsInstallEligibility,
  extractWindowsZipToStaging,
  validateWindowsStagingDir,
} from './windowsUpdater';
