import type { NextConfig } from 'next'
import createNextIntlPlugin from 'next-intl/plugin'

const nextConfig: NextConfig = {
  // The workspace packages ship raw TypeScript; Next compiles them with the app.
  transpilePackages: [
    '@abacus/application',
    '@abacus/auth',
    '@abacus/commitments',
    '@abacus/core',
    '@abacus/identity',
    '@abacus/investments',
    '@abacus/kernel',
    '@abacus/ledger',
    '@abacus/market',
    '@abacus/platform',
    '@abacus/recoveries',
  ],
  // Self-contained server bundle for the Docker image.
  output: 'standalone',
  // Upgrades are decided in an issue. Left on, `next dev` adds upgrade
  // instructions for agents to AGENTS.md and can stop to ask for an upgrade.
  experimental: { agentUpgrade: false },
  // Never framed: a framed consent page lets another site overlay it and
  // trick the click that hands an AI client the account. Nothing here is meant
  // to be embedded, so the rule holds for every page.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
          { key: 'X-Frame-Options', value: 'DENY' },
        ],
      },
    ]
  },
}

// Points next-intl at src/i18n/request.ts, where a request's language is resolved.
export default createNextIntlPlugin()(nextConfig)
