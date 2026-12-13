const originalFetch = globalThis.fetch
const scenario = process.env.FLEET_QUOTA_SCENARIO

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.href === 'https://chatgpt.com/backend-api/wham/usage') {
    if (scenario === 'unconfigured') return new Response(null, { status: 403 })
    return Response.json({
      plan_type: 'plus', credits: { balance: '3.40' },
      rate_limit: {
        primary_window: { used_percent: scenario === 'warning' ? 94 : 2, limit_window_seconds: 18000, reset_at: 1796975820 },
        secondary_window: { used_percent: 1, limit_window_seconds: 604800, reset_at: 1797238020 },
      },
    })
  }
  if (url.href === 'https://api.deepseek.com/user/balance') {
    return Response.json({ balance_infos: [{ currency: 'CNY', total_balance: '12.40' }, { currency: 'USD', total_balance: '0.00' }] })
  }
  if (url.hostname === '127.0.0.1' || url.hostname === '[::1]') return originalFetch(input, init)
  throw new Error('External requests are disabled for the quota Web fixture')
}
