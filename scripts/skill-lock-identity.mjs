import { win32 } from 'node:path';

// Match the pinned Skills CLI install-folder normalization, not native skill
// IDs or upstream paths. In particular this is not filesystem case folding.
export const skillFolder = (name) => name.toLowerCase().replace(/[^a-z0-9._]+/g, '-')
  .replace(/^[.-]+|[.-]+$/g, '').slice(0, 255) || 'unnamed-skill';

const repoPattern = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/[a-z0-9_.-]+$/u;
export const isPortableSource = (value) => typeof value === 'string' && value.trim() !== ''
  && !win32.isAbsolute(value) && !/^(?:file:|[a-z]:(?!\/\/))/i.test(value)
  && !/[\x00-\x20\\?#]/u.test(value) && !/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(value);

function canonicalGitHubSource(value) {
  if (typeof value !== 'string' || !/^[\x21-\x7e]+$/u.test(value)) return null;
  const source = value.toLowerCase().replace(/\.git$/u, '');
  return repoPattern.test(source) && !source.endsWith('/.') && !source.endsWith('/..') ? source : null;
}

// Normalize for repository comparison and fetching. Keep the original source
// spelling in the inventory. Revision and skillPath are separate lock fields.
export function checkGitHubProvenance({ source, sourceUrl }) {
  const repository = canonicalGitHubSource(source);
  if (!repository) return { reason: 'Invalid GitHub source' };
  if (sourceUrl !== undefined) {
    const url = typeof sourceUrl === 'string' && /^https:\/\/github\.com\/([^?#]+)$/i.exec(sourceUrl);
    if (!url || canonicalGitHubSource(url[1]) !== repository) {
      return { reason: 'Conflicting or unsupported GitHub sourceUrl' };
    }
  }
  return { repository };
}

// Other pinned project-lock providers are not frozen-restore targets. Check
// the relationship the producer writes, not transport or fetch eligibility.
export function sourceProvenanceProblem(entry) {
  const { source, sourceType, sourceUrl } = entry;
  if (sourceType === 'github') return checkGitHubProvenance(entry).reason;
  if (sourceUrl === undefined) return undefined;
  if (sourceType === 'local' && typeof source === 'string' && source.trim() && source === sourceUrl) return undefined;
  const problem = 'Conflicting or unsupported sourceUrl';
  if (sourceType === 'well-known') {
    if (typeof sourceUrl !== 'string' || /[\x00-\x20\\#]/u.test(sourceUrl)) return problem;
    const url = URL.parse(sourceUrl);
    // The pinned producer records this hostname label, not a second full URL.
    return url && ['https:', 'http:'].includes(url.protocol)
      && !url.username && !url.password && url.hostname.replace(/^www\./u, '') === source ? undefined : problem;
  }
  // An exact Git SSH pair carries identical source metadata in both fields.
  if (['git', 'gitlab'].includes(sourceType) && typeof source === 'string' && source === sourceUrl
    && /^ssh:\/\//iu.test(source) && !/[\x00-\x20\\?#]/u.test(source)) {
    const url = URL.parse(source);
    if (url?.hostname && url.pathname.length > 1 && !url.password) return undefined;
  }
  if (!isPortableSource(source) || !isPortableSource(sourceUrl)) return problem;
  if (sourceType === 'download' && source === 'notion') {
    const prefix = 'notion://packs/';
    try {
      return sourceUrl.startsWith(prefix) && decodeURIComponent(sourceUrl.slice(prefix.length)) ? undefined : problem;
    } catch {
      return problem;
    }
  }
  if (source === sourceUrl) return undefined;
  // The pinned generic Git producer also uses a repository label for
  // github.com web URLs. No other transport aliases are inferred here.
  if (['git', 'gitlab'].includes(sourceType) && !checkGitHubProvenance(entry).reason) return undefined;
  return problem;
}

export function describeLockProblem({ code, path, key, keys, reason }) {
  const entries = keys ? ` (${keys.map((value) => JSON.stringify(value)).join(', ')})`
    : key !== undefined ? ` (${JSON.stringify(key)})` : '';
  return `${code} for ${path}${entries}${reason ? `: ${reason}` : ''}`;
}
