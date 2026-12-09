import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeVersionDrift, resolvePackageVersion } from '../../scripts/package-app.mjs';

/**
 * 打包版本号解析的回归测试。
 *
 * 背景缺陷：`resolvePackageVersion()` 曾把 `git describe --tags` 放在 package.json 之前，
 * 导致本地把 package.json 改成 0.1.8 后打包，产物名仍是最近 tag 的 0.1.7。
 * 这里锁定「本地打包以 package.json 为唯一权威」以及 CI / 环境变量的覆盖优先级。
 */
const ORIGINAL_ENV = { ...process.env };
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

beforeEach(() => {
  delete process.env.APP_VERSION;
  delete process.env.GITHUB_REF_NAME;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('resolvePackageVersion', () => {
  it('本地打包使用 package.json 版本，不受最近 git tag 影响', () => {
    const result = resolvePackageVersion();
    expect(result.source).toBe('package.json');
    expect(result.version).toMatch(SEMVER);
  });

  it('APP_VERSION 优先级最高，可覆盖 package.json 与 CI tag', () => {
    process.env.APP_VERSION = 'v9.9.9';
    process.env.GITHUB_REF_NAME = 'v1.2.3';
    expect(resolvePackageVersion()).toEqual({
      version: '9.9.9',
      source: 'env APP_VERSION=v9.9.9',
    });
  });

  it('APP_VERSION 非法时忽略，回退到 package.json', () => {
    process.env.APP_VERSION = 'not-a-version';
    expect(resolvePackageVersion().source).toBe('package.json');
  });

  it('CI tag 触发时使用 GITHUB_REF_NAME 的版本', () => {
    process.env.GITHUB_REF_NAME = 'v2.3.4';
    expect(resolvePackageVersion()).toEqual({ version: '2.3.4', source: 'CI tag v2.3.4' });
  });

  it('GITHUB_REF_NAME 是分支名时忽略', () => {
    process.env.GITHUB_REF_NAME = 'main';
    expect(resolvePackageVersion().source).toBe('package.json');
  });
});

describe('describeVersionDrift', () => {
  it('tag 与包版本不一致时报告漂移', () => {
    expect(describeVersionDrift('0.1.8', 'v0.1.7')).toEqual({
      tag: 'v0.1.7',
      tagVersion: '0.1.7',
      version: '0.1.8',
    });
  });

  it('tag 与包版本一致时不报告漂移', () => {
    expect(describeVersionDrift('0.1.7', 'v0.1.7')).toBeNull();
  });

  it('仓库没有 tag（空字符串）时不报告漂移', () => {
    expect(describeVersionDrift('0.1.8', '')).toBeNull();
  });

  it('tag 不符合 semver 时不报告漂移', () => {
    expect(describeVersionDrift('0.1.8', 'nightly-build')).toBeNull();
  });
});
