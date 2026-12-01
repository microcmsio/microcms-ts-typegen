import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { run } from '../dist/cli.js';

const execFileAsync = promisify(execFile);
const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const workerPath = fileURLToPath(import.meta.url);

// Depth 3 walks every reference at every level and stores the cross product.
// Sixteen self-references currently become 157,285 field-path literals.
// Forty fit in a normal schema and exhaust a 192MB heap. A fix must refuse
// with a limit error, or emit a bounded fieldPaths union, without writing
// that cross product out first.
const FIELD_PATH_CAP = 10_000;
const OUTPUT_CHAR_CAP = 1_000_000;
const ATTACK_FIELD_COUNT = 40;
const ATTACK_HEAP_MB = 192;
const LIMIT_ERROR =
  /field paths?|reference paths?|relation paths?|too many|exceed|fan-out|fanout|path limit/i;

function referenceFields(count, target, kind) {
  return Array.from({ length: count }, (_, index) => ({
    fieldId: `r${String(index).padStart(2, '0')}`,
    name: `Reference ${index}`,
    kind: Array.isArray(kind) ? kind[index] : kind,
    referencedApiEndpoint: target,
    required: false,
  }));
}

function serviceSchema({ apis, schemas }) {
  return { apis, schemas };
}

function selfReference(type, kind, count) {
  return serviceSchema({
    apis: [{ endpoint: 'posts', type }],
    schemas: {
      posts: {
        apiFields: referenceFields(count, 'posts', kind),
        customFields: [],
      },
    },
  });
}

function mutualReference(count) {
  return serviceSchema({
    apis: [
      { endpoint: 'posts', type: 'list' },
      { endpoint: 'authors', type: 'list' },
    ],
    schemas: {
      posts: {
        apiFields: referenceFields(count, 'authors', 'relation'),
        customFields: [],
      },
      authors: {
        apiFields: referenceFields(count, 'posts', 'relationList'),
        customFields: [],
      },
    },
  });
}

function mixedSelfReference(count) {
  const kinds = Array.from({ length: count }, (_, index) =>
    index % 2 === 0 ? 'relation' : 'relationList',
  );
  return selfReference('list', kinds, count);
}

function fieldPathLiteralCounts(source) {
  const counts = [];
  for (const match of source.matchAll(/fieldPaths: ([^;]*);/g)) {
    counts.push((match[1].match(/"(?:\\.|[^"\\])*"/g) ?? []).length);
  }
  return counts;
}

async function fileSize(path) {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
}

function managementFetch(schemas) {
  return async (url) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith('/api/v1/apis')) {
      return {
        ok: true,
        json: async () => ({
          apis: Object.keys(schemas).map((endpoint) => schemas[endpoint].api),
        }),
      };
    }
    const endpoint = decodeURIComponent(pathname.split('/').pop());
    const schema = schemas[endpoint];
    if (!schema) throw new Error(`Unexpected Management API url ${url}`);
    return { ok: true, json: async () => schema.body };
  };
}

function wireSchema(shape) {
  const schemas = {};
  for (const api of shape.apis) {
    schemas[api.endpoint] = { api, body: shape.schemas[api.endpoint] };
  }
  return schemas;
}

async function writeConfig(directory, output) {
  const configPath = join(directory, 'config.ts');
  await writeFile(
    configPath,
    `export default ${JSON.stringify({
      services: {
        main: {
          serviceDomain: 'sample',
          apiKey: 'TEST_ONLY',
          output,
        },
      },
    })};\n`,
  );
  return configPath;
}

async function runCommand(command, shape, directory) {
  const output = join(directory, 'types.ts');
  const configPath = await writeConfig(directory, output);
  let error;
  try {
    await run([command, '--config', configPath], {
      requestIntervalMs: 0,
      fetchImpl: managementFetch(wireSchema(shape)),
    });
  } catch (caught) {
    error = caught;
  }
  return { output, error, bytes: await fileSize(output) };
}

async function assertBoundedExpansion(shape) {
  const directory = await mkdtemp(join(tmpdir(), 'microcms-typegen-fanout-'));
  try {
    const checked = await runCommand('check', shape, directory);
    assert.equal(
      checked.bytes,
      0,
      'check wrote a types file before deciding the schema was safe',
    );
    if (checked.error && LIMIT_ERROR.test(checked.error.message)) {
      const generated = await runCommand('generate', shape, directory);
      assert.ok(
        generated.error && LIMIT_ERROR.test(generated.error.message),
        `generate did not report the same path limit (${generated.error?.message ?? 'no error'})`,
      );
      assert.equal(
        generated.bytes,
        0,
        'generate wrote a types file before refusing the schema',
      );
      return;
    }
    assert.ok(
      checked.error && /out of date/.test(checked.error.message),
      `check finished without a path limit or an out-of-date result (${checked.error?.message ?? 'no error'})`,
    );
    const generated = await runCommand('generate', shape, directory);
    assert.equal(
      generated.error,
      undefined,
      `generate failed (${generated.error?.message})`,
    );
    const content = await readFile(generated.output, 'utf8');
    const counts = fieldPathLiteralCounts(content);
    const largest = counts.length ? Math.max(...counts) : content.length;
    assert.ok(
      largest <= FIELD_PATH_CAP && content.length <= OUTPUT_CHAR_CAP,
      `materialized ${largest} field-path literals (${content.length} bytes)`,
    );
    await run(['check', '--config', join(directory, 'config.ts')], {
      requestIntervalMs: 0,
      fetchImpl: managementFetch(wireSchema(shape)),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function workerMain() {
  const spec = JSON.parse(process.env.MICROCMS_TYPEGEN_FANOUT_SPEC);
  const resultPath = process.env.MICROCMS_TYPEGEN_FANOUT_RESULT;
  try {
    await assertBoundedExpansion(spec);
    await writeFile(resultPath, JSON.stringify({ ok: true }));
  } catch (error) {
    await writeFile(
      resultPath,
      JSON.stringify({ ok: false, reason: String(error.message ?? error) }),
    );
  }
}

if (process.env.MICROCMS_TYPEGEN_FANOUT_WORKER === '1') {
  await workerMain();
} else {
  test('two self-references still generate a bounded field-path union', async () => {
    await assertBoundedExpansion(selfReference('list', 'relation', 2));
  });

  test('list, object, and mutual reference fan-out stay bounded', async () => {
    const failures = [];
    for (const [name, shape] of [
      ['list relation', selfReference('list', 'relation', 16)],
      ['object relationList', selfReference('object', 'relationList', 16)],
      ['mutual references', mutualReference(12)],
    ]) {
      try {
        await assertBoundedExpansion(shape);
      } catch (error) {
        failures.push(`${name}: ${error.message}`);
      }
    }
    assert.deepEqual(failures, []);
  });

  test(
    'attack-sized reference fan-out does not exhaust a 192MB heap',
    { timeout: 180_000 },
    async (t) => {
      const cases = [
        [
          'generate list relation and relationList',
          mixedSelfReference(ATTACK_FIELD_COUNT),
        ],
        [
          'check list relation and relationList',
          mixedSelfReference(ATTACK_FIELD_COUNT),
        ],
        [
          'generate object relationList',
          selfReference('object', 'relationList', ATTACK_FIELD_COUNT),
        ],
        [
          'check object relationList',
          selfReference('object', 'relationList', ATTACK_FIELD_COUNT),
        ],
        ['generate mutual references', mutualReference(ATTACK_FIELD_COUNT)],
        ['check mutual references', mutualReference(ATTACK_FIELD_COUNT)],
      ];
      const failures = [];
      for (const [name, shape] of cases) {
        const directory = await mkdtemp(
          join(tmpdir(), 'microcms-typegen-fanout-heap-'),
        );
        t.after(() => rm(directory, { recursive: true, force: true }));
        const output = join(directory, 'types.ts');
        const resultPath = join(directory, 'result.json');
        let stderr = '';
        let spawnError;
        try {
          await execFileAsync(
            process.execPath,
            [`--max-old-space-size=${ATTACK_HEAP_MB}`, workerPath],
            {
              cwd: projectRoot,
              timeout: 20_000,
              maxBuffer: 2_000_000,
              env: {
                ...process.env,
                MICROCMS_TYPEGEN_FANOUT_WORKER: '1',
                MICROCMS_TYPEGEN_FANOUT_SPEC: JSON.stringify(shape),
                MICROCMS_TYPEGEN_FANOUT_RESULT: resultPath,
              },
            },
          );
        } catch (error) {
          spawnError = error;
          stderr = String(error.stderr ?? '');
        }
        let report;
        try {
          report = JSON.parse(await readFile(resultPath, 'utf8'));
        } catch {
          report = null;
        }
        const bytes = await fileSize(output);
        if (bytes > OUTPUT_CHAR_CAP) {
          failures.push(`${name} wrote ${bytes} bytes`);
          continue;
        }
        if (!report?.ok) {
          const ranOutOfMemory =
            /heap out of memory|FatalProcessOutOfMemory/i.test(stderr);
          const reason = report?.reason
            ? report.reason
            : ranOutOfMemory
              ? `process ran out of memory while expanding reference paths (${spawnError?.signal ?? spawnError?.code ?? 'abort'})`
              : `exited ${spawnError?.code ?? spawnError?.signal ?? 'unknown'}: ${stderr.slice(-400)}`;
          failures.push(`${name}: ${reason}`);
        }
      }
      assert.deepEqual(failures, []);
    },
  );
}
