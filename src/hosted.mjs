export function configuredHostedProvider() {
  const { TERN_PROVIDER: provider, TERN_MODEL: model, TERN_PROVIDER_URL: address,
    TERN_PROVIDER_ALLOW: sharing = '' } = process.env;
  if (!provider || !model || !/^https:\/\/[^/]/i.test(address ?? '') || /[?#\\\s\p{Cc}\p{Cf}]/u.test(address)) {
    return undefined;
  }
  let url;
  try { url = new URL(address); } catch { return undefined; }
  if (!url.hostname || url.username || url.password) return undefined;
  const endpoint = url.href;
  return {
    provider, model, endpoint,
    allow: sharing.trim() ? sharing.split(',').map(kind => kind.trim()) : [],
    async send(payload, { signal }) {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload), redirect: 'error', credentials: 'omit', signal,
      });
      if (!response.ok || !payload.context.diagnosis || !response.body) {
        await response.body?.cancel();
        if (!response.ok) throw new Error('Hosted provider request failed.');
        return undefined;
      }
      const decoder = new TextDecoder();
      let remaining = 16 * 1024;
      let body = '';
      for await (const chunk of response.body) {
        remaining -= chunk.byteLength;
        if (remaining < 0) return undefined;
        body += decoder.decode(chunk, { stream: true });
      }
      try { return JSON.parse(body + decoder.decode()); } catch { return undefined; }
    },
  };
}
