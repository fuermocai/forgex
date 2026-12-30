import { resolve } from 'node:path';
import { readReleaseVersion } from './npm-release.mjs';

const root = resolve(import.meta.dirname, '..');
const version = await readReleaseVersion(root);
const workflowTag = process.env.GITHUB_REF?.startsWith('refs/tags/')
  ? process.env.GITHUB_REF.slice('refs/tags/'.length)
  : undefined;
const tag = process.argv[2] ?? workflowTag;

if (tag && tag !== `v${version}`) {
  throw new Error(`Release tag ${tag} does not match the synchronized version v${version}.`);
}

console.log(`Release versions are synchronized: ${version}${tag ? ` (${tag})` : ''}`);
