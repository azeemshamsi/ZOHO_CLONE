/**
 * Test copy (test.ordexago.com) runs with SANDBOX=1: nothing may leave the server except webhook calls to the
 * app side's registered URLs. Every outbound fetch is refused unless the call is marked as a webhook delivery.
 * (The test copy also holds no live credentials — no Shopify token, courier keys, email or WhatsApp.)
 */
const on = process.env.SANDBOX === "1";

function guardFetch() {
  if (!on || globalThis.__oxSandboxFetch) return;
  const real = globalThis.fetch;
  globalThis.__oxSandboxFetch = true;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url?.url || url);
    if (opts && opts.oxWebhook === true) {
      const { oxWebhook, ...rest } = opts;
      return real(url, rest);
    }
    const host = (() => {
      try {
        return new URL(u).hostname;
      } catch {
        return u.slice(0, 60);
      }
    })();
    if (host === "127.0.0.1" || host === "localhost") return real(url, opts);
    console.log(`[sandbox] blocked outbound call to ${host}`);
    throw new Error(`Test copy (sandbox): outbound call to ${host} blocked`);
  };
}

module.exports = { on, guardFetch };
