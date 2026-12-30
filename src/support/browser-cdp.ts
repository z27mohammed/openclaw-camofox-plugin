/** Firefox profiles have no CDP URL, so there is never a credential to redact. */
export function redactCdpUrl(cdpUrl: string | null | undefined): string | null | undefined {
  return cdpUrl;
}