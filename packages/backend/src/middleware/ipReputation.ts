import type { Request, Response, NextFunction } from 'express';
import logger from '../utils/logger';

/**
 * IP reputation signal attached to a request (F-19).
 *
 * `score` is a 0-100 risk score where higher = more suspicious; `null` means
 * "unknown / not evaluated". Downstream logic (Sybil service, CAPTCHA
 * threshold, anomaly detection) may *consult* this but this middleware never
 * blocks on it — see ipReputationCheck.
 */
export interface IpReputation {
  ip: string | undefined;
  score: number | null;
  flagged: boolean;
  /** Provider/source of the score, or 'unconfigured' when no provider is wired. */
  source: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Populated by ipReputationCheck when IP_REPUTATION_ENABLED=true. */
      ipReputation?: IpReputation;
    }
  }
}

// Feature flag: reputation evaluation is off unless explicitly enabled, so the
// middleware is a pure pass-through by default and adds zero latency.
const ENABLED = process.env.IP_REPUTATION_ENABLED === 'true';

/**
 * Express middleware that attaches `req.ipReputation` when the feature flag is
 * on. Per the F-19 contract it NEVER blocks the request and fails open on any
 * error — its only job is to make a reputation signal available to downstream
 * handlers that choose to consult it.
 *
 * NOTE: No external reputation provider is wired yet. When enabled this attaches
 * a neutral, non-blocking signal (score: null) so downstream code has a stable
 * shape to read. Integrate a real provider (e.g. an IP-intelligence API) inside
 * the try block; keep the fail-open behaviour intact.
 */
export function ipReputationCheck(req: Request, _res: Response, next: NextFunction): void {
  if (!ENABLED) {
    next();
    return;
  }

  try {
    req.ipReputation = {
      ip: req.ip,
      score: null,
      flagged: false,
      source: 'unconfigured',
    };
  } catch (err) {
    // Fail open — a reputation lookup must never break verification submission.
    logger.warn({ err }, 'ipReputationCheck failed; continuing without a reputation signal');
  }

  next();
}

export default ipReputationCheck;
