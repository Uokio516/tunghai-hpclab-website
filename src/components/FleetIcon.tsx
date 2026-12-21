import { useId, type CSSProperties } from "react";

// Line-art pictures of what each node is, drawn in the card's empty corner.
// Stroke uses currentColor; details marked .fi-accent take the brand colour.
// Fans (.fi-fan) spin while the card's GPUs are computing.

export type FleetKind = "triple" | "dual" | "datacenter" | "laptop" | "spark" | "jetson" | "minipc" | "server" | "vm";

export function fleetKind(models: string[], virtual: boolean): FleetKind {
  if (virtual) return "vm";
  const m = models[0];
  if (!m) return "server";
  if (/GB10|DGX\s*Spark/i.test(m)) return "spark";
  if (/Thor|Orin|Jetson|Xavier/i.test(m)) return "jetson";
  // AMD APU boxes (e.g. ASRock AI BOX with Radeon 8060S / Ryzen AI Max).
  if (/Radeon\s*8\d{2}0S|Radeon\s*8[89]0M|Ryzen\s*AI/i.test(m)) return "minipc";
  if (/A100|H100|H200|B200|V100|L40|A40|A30|A10\b|T4\b/i.test(m)) return "datacenter";
  if (/Laptop|Mobile|Max-Q/i.test(m)) return "laptop";
  if (/[3-5]090|[45]080|Titan/i.test(m)) return "triple";
  return "dual";
}

function Fan({ cx, cy, r }: { cx: number; cy: number; r: number }) {
  const blades = Array.from({ length: 7 }, (_, i) => i * (360 / 7));
  return <g>
    <circle className="fi-body" cx={cx} cy={cy} r={r} />
    <g className="fi-fan" style={{ transformOrigin: `${cx}px ${cy}px` }}>
      {blades.map(a => <path key={a} transform={`rotate(${a} ${cx} ${cy})`}
        d={`M${cx} ${cy - r * .28} Q${cx + r * .55} ${cy - r * .55} ${cx + r * .22} ${cy - r * .9}`} />)}
    </g>
    <circle className="fi-accent" cx={cx} cy={cy} r={r * .26} />
  </g>;
}

// Desktop graphics card: shroud, fans, I/O bracket, PCIe fingers.
// Heat wisps above an icon, shown only when its GPUs run hot (see fleet.css).
function Heat({ xs, y }: { xs: number[]; y: number }) {
  return <>{xs.map((x, i) => <path key={x} className="fi-heat" style={{ "--i": i } as CSSProperties} d={`M${x} ${y}c-2 -3 2 -5 0 -8`} />)}</>;
}

function Card({ fans }: { fans: 2 | 3 }) {
  const r = fans === 3 ? 10.5 : 13;
  const xs = fans === 3 ? [28, 52, 76] : [34, 66];
  return <>
    <path d="M8 12v40M8 12h4M8 52h4" />
    <rect className="fi-body" x="12" y="14" width="78" height="34" rx="5" />
    <path className="fi-accent" d="M18 14h30" />
    <path d="M30 48v5h38v-5M36 53v-3M42 53v-3M48 53v-3M54 53v-3M60 53v-3" />
    {xs.map(x => <Fan key={x} cx={x} cy={31} r={r} />)}
    <Heat xs={[32, 46, 60, 74]} y={11} />
  </>;
}

function Datacenter() {
  return <>
    <path d="M6 12v40M6 12h4M6 52h4" />
    <rect className="fi-body" x="10" y="16" width="80" height="30" rx="3" />
    {Array.from({ length: 13 }, (_, i) => <path key={i} className="fi-fin" style={{ "--i": i } as CSSProperties} d={`M${20 + i * 4.5} 21v20`} />)}
    <rect className="fi-accent" x="76" y="23" width="9" height="16" rx="1.5" />
    <rect className="fi-core" x="78.5" y="26" width="4" height="10" rx="1" stroke="none" />
    <path d="M26 46v6h40v-6" />
    <Heat xs={[30, 44, 58, 72]} y={13} />
  </>;
}

// Laptop: GPU die on the screen. With load, signals run out along the traces,
// the die glows, and at full load heat rises past the hinge (see fleet.css).
function Laptop() {
  const clip = useId().replace(/:/g, "");
  return <>
    <defs>
      <clipPath id={`ls${clip}`}><rect x="20" y="8" width="56" height="36" rx="3" /></clipPath>
      <linearGradient id={`lg${clip}`} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="#fff3dc" stopOpacity="0" /><stop offset=".5" stopColor="#fff3dc" stopOpacity=".35" /><stop offset="1" stopColor="#fff3dc" stopOpacity="0" /></linearGradient>
    </defs>
    <rect className="fi-body" x="20" y="8" width="56" height="36" rx="3" />
    <path className="fi-body" d="M10 48h76l-5 6H15z" />
    <path d="M42 48v2h12v-2" />
    <path className="fi-trace" d="M44 15v-3M48 15v-3M52 15v-3M44 37v3M48 37v3M52 37v3M37 22h-12M37 26h-12M37 30h-12M59 22h12M59 26h12M59 30h12" />
    <rect className="fi-accent" x="40" y="18" width="16" height="16" rx="2" />
    <rect className="fi-core" x="44" y="22" width="8" height="8" rx="1" stroke="none" />
    <path d="M44 15v3M48 15v3M52 15v3M44 34v3M48 34v3M52 34v3M37 22h3M37 26h3M37 30h3M56 22h3M56 26h3M56 30h3" />
    <g clipPath={`url(#ls${clip})`}><rect className="fi-scan" x="20" y="8" width="56" height="10" fill={`url(#lg${clip})`} stroke="none" /></g>
    {[0, 1, 2].map(i => <path key={i} className="fi-heat" style={{ "--i": i } as CSSProperties} d={`M${80 + i * 4} 44c-2 -3 2 -5 0 -8`} />)}
  </>;
}

// DGX Spark: a small box whose front is the gold metal-foam grille. Its
// animation grows with load (see fleet.css): a calm effect picked per machine,
// then twinkling sparks, then sparks with heat rising off the top.
const rand = (n: number) => { const x = Math.sin(n * 12.9898) * 43758.5453; return x - Math.floor(x); };
function Spark() {
  const clip = useId().replace(/:/g, "");
  const dots = [];
  for (let row = 0; row < 4; row++) for (let col = 0; col < 11; col++) {
    const i = row * 11 + col;
    dots.push(<circle key={i} cx={20 + col * 4.9 + (row % 2) * 2.4} cy={34 + row * 4.4} r={1.05}
      style={{ "--c": col + row * .5, "--d": `${(1.2 + rand(i) * 1.6).toFixed(2)}s`, "--t": `${(-rand(i + 99) * 2).toFixed(2)}s` } as CSSProperties} />);
  }
  return <>
    <defs>
      <clipPath id={`fs${clip}`}><rect x="14" y="28" width="56" height="24" rx="2.5" /></clipPath>
      <linearGradient id={`fg${clip}`} x1="0" x2="1"><stop offset="0" stopColor="#fff3dc" stopOpacity="0" /><stop offset=".5" stopColor="#fff3dc" stopOpacity=".55" /><stop offset="1" stopColor="#fff3dc" stopOpacity="0" /></linearGradient>
    </defs>
    <path className="fi-body" d="M14 28l16-12h56l-16 12z" />
    <path className="fi-body" d="M70 28l16-12v22L70 52z" />
    <rect className="fi-body" x="14" y="28" width="56" height="24" rx="2.5" />
    <g className="fi-accent-fill fi-grille">{dots}</g>
    <g clipPath={`url(#fs${clip})`}><rect className="fi-scan" x="14" y="28" width="16" height="24" fill={`url(#fg${clip})`} stroke="none" /></g>
    <circle className="fi-led" cx="76" cy="44" r="1.4" stroke="none" />
    {[0, 1, 2, 3].map(i => <path key={i} className="fi-heat" style={{ "--i": i } as CSSProperties} d={`M${34 + i * 11} 18c-2 -3 2 -5 0 -8`} />)}
  </>;
}

// Jetson-style developer kit: carrier board, heatsink, fan.
function Jetson() {
  return <>
    <rect className="fi-body" x="10" y="40" width="76" height="12" rx="2" />
    <path d="M16 52v3M80 52v3M22 46h8M66 46h8" />
    <rect className="fi-body" x="20" y="16" width="56" height="24" rx="2" />
    {Array.from({ length: 9 }, (_, i) => <path key={i} d={`M${24 + i * 6} 18v4`} />)}
    <Fan cx={48} cy={30} r={8.5} />
    <path className="fi-accent" d="M22 40h52" />
    <circle className="fi-led" cx="80" cy="46" r="1.3" stroke="none" />
    <Heat xs={[36, 48, 60]} y={13} />
  </>;
}

// Compact AI mini PC: a small cube with a front intake fan and vent slots.
function MiniPc() {
  return <>
    <path className="fi-body" d="M24 18l10-8h38l-10 8z" />
    <path className="fi-body" d="M62 18l10-8v36l-10 8z" />
    <rect className="fi-body" x="24" y="18" width="38" height="36" rx="2.5" />
    <Fan cx={43} cy={33} r={10} />
    <path d="M29 49h4M35 49h4M41 49h4" />
    <circle className="fi-led" cx="56" cy="49" r="1.3" stroke="none" />
    <path className="fi-accent" d="M27 22h32" />
    <path d="M66 20v22M69 18v22" />
    <Heat xs={[40, 52, 64]} y={7} />
  </>;
}

function Rack() {
  return <>
    {[12, 30].map(y => <g key={y}>
      <rect className="fi-body" x="10" y={y} width="76" height="15" rx="2" />
      {[48, 54, 60, 66, 72].map((x, i) => <path key={x} className="fi-bay" style={{ "--d": `${(0.5 + rand(x + y) * 0.9).toFixed(2)}s`, "--t": `${(-rand(x * y) * 1.2).toFixed(2)}s` } as CSSProperties} d={`M${x} ${y + 4}v7`} />)}
      <circle className="fi-accent-fill" cx="18" cy={y + 7.5} r="1.6" />
      <circle className="fi-act" style={{ "--t": `${y === 12 ? 0 : -0.4}s` } as CSSProperties} cx="24" cy={y + 7.5} r="1.6" />
    </g>)}
    <Heat xs={[36, 50, 64]} y={9} />
    <path d="M14 45v6M82 45v6" />
  </>;
}

function Vm() {
  return <>
    <rect className="fi-body" x="30" y="8" width="54" height="34" rx="3" />
    <path d="M30 15h54" />
    <rect className="fi-body" x="12" y="20" width="54" height="34" rx="3" />
    <path d="M12 27h54" />
    <g className="fi-cube"><path className="fi-accent" d="M39 33l9 5v10l-9 5-9-5V38zM30 38l9 5 9-5M39 43v10" /></g>
    <path className="fi-trace" d="M66 36h6M66 44h10v-2" />
    {[0, 1, 2].map(i => <circle key={i} className="fi-dot" style={{ "--i": i } as CSSProperties} cx={72 + i * 4} cy="11.5" r="1" stroke="none" />)}
  </>;
}

const CALM = { spark: ["wave", "breathe", "scan"], laptop: ["flow", "breathe", "scan"] } as const;
// Spark and laptop effect by GPU load: still under 20 %, a calm effect (fixed per machine) to
// 60 %, twinkling sparks to 85 %, sparks plus rising heat above that.
function animMode(kind: "spark" | "laptop", load: number | null, seed: string) {
  if (load == null || load < 20) return "idle";
  const calm = CALM[kind];
  if (load < 60) return calm[[...seed].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7) % calm.length];
  return load < 85 ? "spark" : "blaze";
}

export function FleetIcon({ kind, count, load, seed = "" }: { kind: FleetKind; count: number; load: number | null; seed?: string }) {
  const busy = load != null && load >= 20;
  return <span className="fleet-icon" data-kind={kind} data-busy={busy} data-hot={busy && load >= 80}
    data-anim={kind === "spark" || kind === "laptop" ? animMode(kind, load, seed) : undefined} aria-hidden="true">
    <svg viewBox="0 0 96 64" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      {kind === "triple" ? <Card fans={3} /> : kind === "dual" ? <Card fans={2} /> : kind === "datacenter" ? <Datacenter />
        : kind === "laptop" ? <Laptop /> : kind === "spark" ? <Spark /> : kind === "jetson" ? <Jetson /> : kind === "minipc" ? <MiniPc />
        : kind === "vm" ? <Vm /> : <Rack />}
    </svg>
    {count > 1 && <em>×{count}</em>}
  </span>;
}
