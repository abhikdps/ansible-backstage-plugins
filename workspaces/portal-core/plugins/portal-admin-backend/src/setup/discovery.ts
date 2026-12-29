import type { Config } from '@backstage/config';
import type { AapSetupConnection } from '@ansible/aap-common';
import { Agent, fetch } from 'undici';

type Organization = { id: number; name: string };

export function canonicalBase(value: string) {
  return new URL(value).href.replace(/\/+$/, '');
}

/** Send the service credential only to the exact deployment-approved AAP endpoint. */
export async function discoverOrganizations(
  candidate: AapSetupConnection,
  allowedUrls: readonly string[],
) {
  const base = canonicalBase(candidate.baseUrl);
  if (!allowedUrls.some(url => canonicalBase(url) === base)) {
    throw new Error('The AAP URL is outside the configured setup targets.');
  }
  const endpoint = new URL(`${base}/api/gateway/v1/organizations/`);
  const firstPage = new URL(endpoint);
  firstPage.searchParams.set('page_size', '100');
  const signal = AbortSignal.timeout(8000);
  const organizations = new Map<number, Organization>();
  let url: URL | undefined = firstPage;
  const dispatcher =
    candidate.checkSSL === false
      ? new Agent({ connect: { rejectUnauthorized: false } })
      : undefined;
  try {
    for (let page = 0; url && page < 10; page += 1) {
      const result = await fetch(url, {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${candidate.token}`,
        },
        redirect: 'error',
        dispatcher,
        signal,
      });
      if (!result.ok)
        throw new Error('AAP did not authorize organization discovery.');
      const data: unknown = await result.json();
      if (
        !data ||
        typeof data !== 'object' ||
        !('results' in data) ||
        !Array.isArray(data.results)
      ) {
        throw new Error('AAP returned an invalid organization list.');
      }
      for (const entry of data.results) {
        if (
          Number.isSafeInteger(entry?.id) &&
          entry.id > 0 &&
          typeof entry.name === 'string' &&
          entry.name.trim()
        ) {
          organizations.set(entry.id, {
            id: entry.id,
            name: entry.name.trim(),
          });
        }
      }
      const next = 'next' in data ? data.next : undefined;
      url = typeof next === 'string' && next ? new URL(next, url) : undefined;
      if (
        url &&
        (url.origin !== endpoint.origin ||
          url.pathname !== endpoint.pathname ||
          url.username ||
          url.password ||
          url.hash)
      ) {
        throw new Error('AAP returned an invalid organization page.');
      }
    }
    if (url)
      throw new Error(
        'AAP organization discovery exceeded the setup page limit.',
      );
    return [...organizations.values()];
  } finally {
    await dispatcher?.destroy();
  }
}

export function organizationPolicy(config: Config, environment: string) {
  const root = config.has('catalog.providers.aap')
    ? 'catalog.providers.aap'
    : 'catalog.providers.rhaap';
  const provider = config.getOptionalConfig(`${root}.${environment}`);
  const raw = provider?.getOptional('orgs');
  const values = typeof raw === 'string' ? raw.split(',') : raw;
  const lockedOrgs = Array.isArray(values)
    ? values.map(value => String(value).trim().toLowerCase()).filter(Boolean)
    : undefined;
  return {
    lockedOrgs: lockedOrgs?.length ? lockedOrgs : undefined,
    multiOrgEnabled: provider?.getOptionalBoolean('multiOrgEnabled'),
  };
}

export function selectOrganizations(
  requested: unknown,
  available: readonly Organization[],
  policy: ReturnType<typeof organizationPolicy>,
) {
  if (
    !Array.isArray(requested) ||
    !requested.length ||
    requested.length > 100 ||
    !requested.every(id => Number.isSafeInteger(id) && id > 0) ||
    new Set(requested).size !== requested.length
  )
    return undefined;
  const chosen = requested.map(id => available.find(org => org.id === id));
  if (chosen.some(org => !org)) return undefined;
  const orgs = chosen.map(org => org!.name.toLowerCase());
  const multiOrgEnabled = policy.multiOrgEnabled ?? orgs.length > 1;
  if (
    new Set(orgs).size !== orgs.length ||
    (!multiOrgEnabled && orgs.length !== 1)
  )
    return undefined;
  if (policy.lockedOrgs) {
    const locked = multiOrgEnabled
      ? policy.lockedOrgs
      : policy.lockedOrgs.slice(0, 1);
    if (
      orgs.length !== locked.length ||
      locked.some(org => !orgs.includes(org))
    )
      return undefined;
  }
  return { orgs, multiOrgEnabled };
}
