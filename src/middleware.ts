import { RegenClient } from '@toknwrks/regen-compute-client'
import type { RetireRequest } from '@toknwrks/regen-compute-client'

export interface WithRegenOptions {
  /** API key from compute.regen.network — format: rfa_... */
  apiKey: string
  /** Base URL for the Regen Compute API (default: https://compute.regen.network/api/v1) */
  baseUrl?: string
  /** Credit class to retire (default: "C" for carbon) */
  creditClass?: RetireRequest['credit_class']
  /** Name to appear on the retirement certificate */
  beneficiaryName?: string
  /** ISO jurisdiction code, e.g. "US" */
  jurisdiction?: RetireRequest['jurisdiction']
  /** Override the reason on the certificate (default: "AI session footprint") */
  reason?: string
  /**
   * Called after a successful retirement — useful for logging or analytics.
   * Errors here are swallowed to avoid affecting the response.
   */
  onRetire?: (result: { session_minutes: number; co2_kg: number; tx_hash?: string; certificate_url?: string | null }) => void
  /**
   * Called when retirement fails — useful for monitoring.
   * Errors are always swallowed; this is fire-and-forget.
   */
  onError?: (error: unknown) => void
  /**
   * Disable the middleware entirely (e.g. process.env.NODE_ENV === 'test').
   * Default: true
   */
  enabled?: boolean
}

type NextHandler = (req: Request) => Promise<Response> | Response

/**
 * Wraps a Next.js App Router route handler to automatically estimate and
 * retire ecological credits after each AI response.
 *
 * Retirement is fire-and-forget — it never blocks or errors the response.
 * Duration is measured from request receipt to stream completion.
 *
 * @example
 * // app/api/chat/route.ts
 * import { withRegen } from '@toknwrks/regen-compute-nextjs'
 *
 * async function handler(req: Request) {
 *   const stream = await callYourAI(req)
 *   return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
 * }
 *
 * export const POST = withRegen(handler, { apiKey: process.env.REGEN_API_KEY! })
 */
export function withRegen(handler: NextHandler, options: WithRegenOptions): NextHandler {
  const {
    apiKey,
    baseUrl,
    creditClass = 'C',
    beneficiaryName,
    jurisdiction,
    reason = 'AI session footprint',
    onRetire,
    onError,
    enabled = true,
  } = options

  if (!enabled) return handler

  const client = new RegenClient({ apiKey, ...(baseUrl ? { baseUrl } : {}) })

  return async function wrappedHandler(req: Request): Promise<Response> {
    const startMs = Date.now()

    const response = await handler(req)

    // Fire retirement after the stream finishes, without blocking the response
    const body = response.body

    if (!body) {
      // No body — retire immediately based on elapsed time so far
      retireInBackground(client, startMs, Date.now(), {
        creditClass, beneficiaryName, jurisdiction, reason, onRetire, onError,
      })
      return response
    }

    // Wrap the body stream — fire retirement when the stream flushes
    let endMs: number
    const transform = new TransformStream<Uint8Array, Uint8Array>({
      flush() {
        endMs = Date.now()
        retireInBackground(client, startMs, endMs, {
          creditClass, beneficiaryName, jurisdiction, reason, onRetire, onError,
        })
      },
    })

    const wrappedBody = body.pipeThrough(transform)

    return new Response(wrappedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
}

// ─── Internal ────────────────────────────────────────────────────────────────

interface RetireOptions {
  creditClass: RetireRequest['credit_class']
  beneficiaryName: WithRegenOptions['beneficiaryName']
  jurisdiction: WithRegenOptions['jurisdiction']
  reason: string
  onRetire: WithRegenOptions['onRetire']
  onError: WithRegenOptions['onError']
}

function retireInBackground(
  client: RegenClient,
  startMs: number,
  endMs: number,
  opts: RetireOptions,
): void {
  const session_minutes = Math.max((endMs - startMs) / 60_000, 0.1)

  // Fire and forget — never throw
  Promise.resolve()
    .then(async () => {
      const footprint = await client.footprint({ session_minutes })

      const quantity = Math.max(footprint.equivalent_carbon_credits ?? 0.000001, 0.000001)

      const result = await client.retire({
        credit_class: opts.creditClass,
        quantity,
        beneficiary_name: opts.beneficiaryName,
        jurisdiction: opts.jurisdiction,
        reason: opts.reason,
      })

      opts.onRetire?.({
        session_minutes,
        co2_kg: footprint.co2_kg,
        tx_hash: result.status === 'success' ? result.tx_hash : undefined,
        certificate_url: result.status === 'success' ? result.certificate_url : null,
      })
    })
    .catch((err: unknown) => {
      opts.onError?.(err)
    })
}
