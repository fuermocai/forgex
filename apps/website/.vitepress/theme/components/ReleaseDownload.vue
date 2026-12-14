<script setup lang="ts">
import { onMounted, ref } from 'vue';

/**
 * Windows 下载卡片：访问时从 GitHub Releases 实时读取最新安装包。
 *
 * 为什么不用 /releases/latest：当前 Release 是 Pre-release，该接口不返回预发行版，
 * 因此使用列表接口取"非草稿中最近发布且带 win-x64.exe 附件"的一条。
 * GitHub API 未认证限额为 60 次/小时/IP，失败时退回 Releases 页面链接，
 * 保证下载入口不会消失。
 */
interface ReleaseAsset {
  name: string;
  size: number;
  download_count: number;
  browser_download_url: string;
}

interface GitHubRelease {
  tag_name: string;
  prerelease: boolean;
  draft: boolean;
  published_at: string | null;
  html_url: string;
  assets: ReleaseAsset[];
}

interface WindowsRelease {
  tag: string;
  prerelease: boolean;
  filename: string;
  downloadUrl: string;
  sizeBytes: number;
  downloadCount: number;
  publishedAt: string | null;
  releaseUrl: string;
  /** 从安装包文件名解析的客户端版本，例如 ForgeX-0.7.2-win-x64.exe → 0.7.2 */
  clientVersion: string | null;
}

const RELEASES_API = 'https://api.github.com/repos/fuermocai/forgex/releases';
const RELEASES_PAGE = 'https://github.com/fuermocai/forgex/releases';

const status = ref<'loading' | 'ready' | 'fallback'>('loading');
const release = ref<WindowsRelease | null>(null);

// SPA 内导航时复用结果，避免重复消耗 API 限额
let cache: WindowsRelease | null | undefined;

function pickLatestWindowsRelease(releases: GitHubRelease[]): WindowsRelease | null {
  const sorted = releases
    .filter((item) => !item.draft)
    .sort((a, b) => Date.parse(b.published_at ?? '') - Date.parse(a.published_at ?? ''));
  for (const item of sorted) {
    // blockmap 等附件以 .exe 结尾之外的后缀命名，不会被误选
    const asset = item.assets.find((entry) => /win-x64\.exe$/i.test(entry.name));
    if (!asset) continue;
    return {
      tag: item.tag_name,
      prerelease: item.prerelease,
      filename: asset.name,
      downloadUrl: asset.browser_download_url,
      sizeBytes: asset.size,
      downloadCount: asset.download_count,
      publishedAt: item.published_at,
      releaseUrl: item.html_url,
      clientVersion: asset.name.match(/(\d+\.\d+\.\d+)/)?.[1] ?? null,
    };
  }
  return null;
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '未知大小';
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

function formatCount(count: number): string {
  if (!Number.isFinite(count)) return '—';
  return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
}

function formatDate(iso: string | null): string {
  if (!iso || Number.isNaN(Date.parse(iso))) return '—';
  return new Date(iso).toISOString().slice(0, 10);
}

async function load(): Promise<void> {
  if (cache !== undefined) {
    release.value = cache;
    status.value = cache ? 'ready' : 'fallback';
    return;
  }
  try {
    const response = await fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json' } });
    if (!response.ok) throw new Error(`GitHub API ${response.status}`);
    const releases = (await response.json()) as GitHubRelease[];
    const picked = pickLatestWindowsRelease(Array.isArray(releases) ? releases : []);
    cache = picked;
    release.value = picked;
    status.value = picked ? 'ready' : 'fallback';
  } catch {
    cache = null;
    status.value = 'fallback';
  }
}

onMounted(load);
</script>

<template>
  <div class="fx-release">
    <p v-if="status === 'loading'" class="fx-release__loading">正在获取最新版本信息…</p>

    <template v-else-if="status === 'ready' && release">
      <div class="fx-release__head">
        <div>
          <p class="fx-release__title">ForgeX Desktop</p>
          <p class="fx-release__sub">开源 Coding &amp; DevOps Agent · Windows x64 · EXE</p>
        </div>
        <span v-if="release.prerelease" class="fx-release__badge">Pre-release</span>
      </div>

      <a class="fx-release__button" :href="release.downloadUrl" rel="noopener">
        下载 {{ release.filename }}
      </a>

      <dl class="fx-release__meta">
        <div><dt>发行版本</dt><dd>{{ release.tag }}</dd></div>
        <div><dt>客户端版本</dt><dd>{{ release.clientVersion ?? '—' }}</dd></div>
        <div><dt>大小</dt><dd>{{ formatSize(release.sizeBytes) }}</dd></div>
        <div><dt>下载次数</dt><dd>{{ formatCount(release.downloadCount) }}</dd></div>
        <div><dt>发布日期</dt><dd>{{ formatDate(release.publishedAt) }}</dd></div>
      </dl>

      <p class="fx-release__note">
        版本信息在访问时从 GitHub Releases 实时获取，发布新版本后官网无需重新部署。
        <a :href="release.releaseUrl" rel="noopener">发行说明</a>
        <span class="fx-release__sep">·</span>
        <a :href="RELEASES_PAGE" rel="noopener">全部版本</a>
      </p>
    </template>

    <template v-else>
      <div class="fx-release__head">
        <div>
          <p class="fx-release__title">ForgeX Desktop</p>
          <p class="fx-release__sub">暂时无法获取版本信息（通常是 GitHub API 匿名限流）</p>
        </div>
      </div>
      <a class="fx-release__button" :href="RELEASES_PAGE" rel="noopener">前往 Releases 页面下载</a>
    </template>
  </div>
</template>

<style scoped>
.fx-release {
  max-width: 560px;
  margin: 20px 0 28px;
  padding: 20px 22px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 14px;
  background: var(--vp-c-bg-soft);
}

.fx-release__loading {
  margin: 0;
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  color: var(--vp-c-text-3);
}

.fx-release__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.fx-release__title {
  margin: 0;
  font-family: var(--vp-font-family-mono);
  font-size: 18px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.fx-release__sub {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--vp-c-text-2);
}

.fx-release__badge {
  flex-shrink: 0;
  padding: 3px 10px;
  border: 1px solid rgba(61, 220, 151, 0.45);
  border-radius: 999px;
  background: rgba(61, 220, 151, 0.12);
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--vp-c-brand-1);
}

.fx-release__button {
  display: inline-block;
  margin-top: 16px;
  padding: 10px 20px;
  border-radius: 10px;
  background: var(--vp-c-brand-1);
  color: #06130c;
  font-family: var(--vp-font-family-mono);
  font-size: 14px;
  font-weight: 600;
  text-decoration: none;
  transition: background 0.2s ease;
  word-break: break-all;
}

.fx-release__button:hover {
  background: var(--vp-c-brand-2);
  color: #06130c;
}

.fx-release__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 28px;
  margin: 18px 0 0;
}

.fx-release__meta > div {
  min-width: 96px;
}

.fx-release__meta dt {
  font-size: 12px;
  color: var(--vp-c-text-3);
}

.fx-release__meta dd {
  margin: 2px 0 0;
  font-family: var(--vp-font-family-mono);
  font-size: 14px;
  color: var(--vp-c-text-1);
}

.fx-release__note {
  margin: 16px 0 0;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--vp-c-text-3);
}

.fx-release__note a {
  color: var(--vp-c-brand-1);
  text-decoration: none;
}

.fx-release__note a:hover {
  text-decoration: underline;
}

.fx-release__sep {
  margin: 0 6px;
}
</style>
