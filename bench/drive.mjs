/**
 * Drives the bench worker over HTTP and reports per-hash cost.
 *
 * Timing is done here rather than inside the Worker because a Worker's clock
 * does not advance during pure compute. The handler is pure compute over a
 * cached payload, so a warm request costs hashing plus a fixed per-request
 * overhead; that overhead is measured separately with `alg=none` at the same
 * size and iteration count, and subtracted.
 *
 * `min` is the headline rather than the median: the work is CPU-bound, so the
 * fastest sample is the one least contaminated by scheduler noise. The median
 * is printed alongside so a noisy run is visible rather than silent.
 */

const BASE = process.env.BENCH_URL ?? 'http://127.0.0.1:8787';

const SIZES = [
	['100 KB', 100_000],
	['1 MiB', 1024 * 1024],
	['10 MiB', 10 * 1024 * 1024],
];

const ALGS = [
	'sha256-subtle',
	'sha256-noble',
	'keccak-wasm',
	'keccak-jssha3',
	'keccak-noble',
];

/** enough iterations that fixed overhead is noise, few enough to finish */
function itersFor(size) {
	if (size <= 100_000) return 50;
	if (size <= 1024 * 1024) return 10;
	return 2;
}

async function timeOnce(alg, size, iters) {
	const t0 = performance.now();
	const r = await fetch(`${BASE}/?alg=${alg}&size=${size}&iters=${iters}`);
	await r.arrayBuffer();
	return performance.now() - t0;
}

async function measure(alg, size, iters, reps) {
	const samples = [];
	for (let i = 0; i < reps; i++) samples.push(await timeOnce(alg, size, iters));
	samples.sort((a, b) => a - b);
	return {min: samples[0], median: samples[Math.floor(samples.length / 2)]};
}

// every keccak must agree before any number means anything
const selftest = await (await fetch(`${BASE}/?alg=selftest`)).json();
const keccaks = new Set(
	Object.entries(selftest)
		.filter(([k]) => k.startsWith('keccak-'))
		.map(([, v]) => v),
);
if (keccaks.size !== 1) {
	console.error('keccak implementations disagree:', selftest);
	process.exit(1);
}
if (selftest['sha256-subtle'] !== selftest['sha256-noble']) {
	console.error('sha256 implementations disagree:', selftest);
	process.exit(1);
}
if (!selftest['ed25519-accepts'] || !selftest['ed25519-rejects']) {
	console.error('ed25519 verification is not working:', selftest);
	process.exit(1);
}
console.log(`selftest ok: keccak256("waxdb") = ${[...keccaks][0]}`);
// `webcrypto` is what a deployed Worker runs. Anything else means the number
// below is the JS fallback's and must not be quoted as the Worker's.
console.log(`ed25519 backend in this workerd: ${selftest['ed25519-backend']}`);

const results = [];

for (const [label, size] of SIZES) {
	const iters = itersFor(size);

	// warm every path for this size before timing any of it, so JIT warmup and
	// payload generation are not billed to whichever alg happens to run first
	for (const alg of ['none', ...ALGS]) await timeOnce(alg, size, iters);

	const overhead = await measure('none', size, iters, 7);

	for (const alg of ALGS) {
		const total = await measure(alg, size, iters, 7);
		const msPerHash = (total.min - overhead.min) / iters;
		results.push({
			size: label,
			bytes: size,
			alg,
			msPerHash,
			msPerHashMedian: (total.median - overhead.median) / iters,
			mibPerSec: size / 1024 / 1024 / (msPerHash / 1000),
		});
	}
}

// The constant cost of a request: verifying one signature, whatever the
// payload. Every write pays it once and so does every authenticated read.
// `ed25519-verify` is what the protocol does (DECISIONS.md #21);
// `keccak-message` plus `recover` is the secp256k1 and EIP-191 it replaced,
// kept so the comparison stays reproducible.
const CONSTANT_ALGS = [
	'keccak-message',
	'recover',
	'ed25519-verify',
	'ed25519-verify-noble',
];
/** the algs that return 1 per successful verification, so the sum is checkable */
const VERIFIERS = new Set(['ed25519-verify', 'ed25519-verify-noble']);
const constants = [];
{
	const size = 16;
	const iters = 500;
	for (const alg of ['none', ...CONSTANT_ALGS]) {
		// several warm requests each: an elliptic-curve verify takes far longer
		// to reach optimised code than a hash loop does
		for (let i = 0; i < 5; i++) await timeOnce(alg, size, iters);
	}
	for (const alg of VERIFIERS) {
		const r = await fetch(`${BASE}/?alg=${alg}&size=${size}&iters=${iters}`);
		const {acc} = await r.json();
		if (acc !== iters) {
			console.error(`${alg}: ${acc} of ${iters} signatures verified`);
			process.exit(1);
		}
	}
	const overhead = await measure('none', size, iters, 15);
	for (const alg of CONSTANT_ALGS) {
		const total = await measure(alg, size, iters, 15);
		constants.push({
			alg,
			usPerOp: ((total.min - overhead.min) / iters) * 1000,
			usPerOpMedian: ((total.median - overhead.median) / iters) * 1000,
		});
	}
}

const pad = (s, n) => String(s).padEnd(n);
const padl = (s, n) => String(s).padStart(n);

console.log();
console.log(
	`${pad('payload', 10)}${pad('algorithm', 16)}${padl('ms / hash', 12)}${padl('(median)', 11)}${padl('MiB/s', 9)}`,
);
console.log('-'.repeat(58));
let lastSize = null;
for (const r of results) {
	if (lastSize !== null && r.size !== lastSize) console.log();
	lastSize = r.size;
	console.log(
		`${pad(r.size, 10)}${pad(r.alg, 16)}${padl(r.msPerHash.toFixed(3), 12)}` +
			`${padl(r.msPerHashMedian.toFixed(3), 11)}${padl(r.mibPerSec.toFixed(0), 9)}`,
	);
}
console.log();
for (const c of constants) {
	console.log(
		`${pad(c.alg, 26)}${padl(c.usPerOp.toFixed(1), 10)} us` +
			`${padl(`(median ${c.usPerOpMedian.toFixed(1)})`, 18)}`,
	);
}
console.log();

fs_writeResults();

function fs_writeResults() {
	const out = new URL('./results.json', import.meta.url);
	const body = JSON.stringify(
		{
			measuredAt: new Date().toISOString(),
			ed25519Backend: selftest['ed25519-backend'],
			results,
			constants,
		},
		null,
		'\t',
	);
	import('node:fs').then((fs) => {
		fs.writeFileSync(out, body + '\n');
		console.log(`wrote ${out.pathname}`);
	});
}
