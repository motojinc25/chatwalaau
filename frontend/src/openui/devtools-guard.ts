// Stop @openuidev/react-lang from auto-mounting its devtools panel in development builds (`pnpm dev`)
// (CTR-0302, PRP-0291, UDR-0271 D2, RES-0017 F4). react-lang checks this global flag when it is first
// evaluated, so this module MUST be imported before any module that imports @openuidev/react-lang.
// Production builds drop the auto-mount block anyway; this guard covers development.
;(globalThis as Record<symbol, unknown>)[Symbol.for('openui.devtools.autoMount')] = true

export {}
