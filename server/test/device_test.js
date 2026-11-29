// Choosing a device and fitting filters to its limits: the pure logic with
// made-up devices, then the same paths on the real device.
const expect = require('chai').expect;
const gpu = require(__dirname + '/../lib/gpu_filters');
const choice = require(__dirname + '/../lib/device_choice');
const system = require(__dirname + '/../lib/system');
const neural = require(__dirname + '/../lib/filters/neural');
const { Plan, buf, int } = require(__dirname + '/../lib/filters/plan');
const ref = require(__dirname + '/reference');

const GB = 1024 * 1024 * 1024;

function fakeDevice(overrides) {
  return Object.assign({
    platform: 'Test', name: 'Device', type: 'gpu', available: true, compilerAvailable: true,
    unifiedMemory: true, globalMemBytes: 2 * GB, maxAllocBytes: GB / 2,
    imageSupport: true, image2dMaxWidth: 16384, image2dMaxHeight: 16384
  }, overrides);
}

describe('choosing a device', () => {
  const devices = [
    fakeDevice({ index: 0, platform: 'Apple', name: 'Intel Core i5 CPU', type: 'cpu', globalMemBytes: 16 * GB }),
    fakeDevice({ index: 1, platform: 'Apple', name: 'Intel Iris Graphics', globalMemBytes: 1.5 * GB }),
    fakeDevice({ index: 2, platform: 'Apple', name: 'AMD Radeon Pro 560X', unifiedMemory: false, globalMemBytes: 4 * GB }),
    fakeDevice({ index: 3, platform: 'Portable Computing Language', platformVendor: 'The pocl project',
      name: 'cpu-haswell-AMD EPYC 7763', vendor: 'AuthenticAMD', version: 'OpenCL 3.0 PoCL 5.0+debian', type: 'cpu' }),
    fakeDevice({ index: 4, platform: 'rusticl', name: 'llvmpipe (LLVM 17.0.6, 256 bits)', type: 'cpu', available: false })
  ];
  const indexes = (setting) => choice.candidates(devices, setting).map((d) => d.index);

  it('prefers a discrete GPU, then an integrated one, then the CPU', () => {
    expect(indexes()).to.eql([2, 1, 0, 3]);
    expect(indexes('auto')).to.eql([2, 1, 0, 3]);
    expect(indexes('any')).to.eql([2, 1, 0, 3]);
  });

  it('filters by type', () => {
    expect(indexes('gpu')).to.eql([2, 1]);
    expect(indexes('CPU')).to.eql([0, 3]);
  });

  it('picks a device by index or by part of its name', () => {
    expect(indexes('1')).to.eql([1]);
    expect(indexes('radeon')).to.eql([2]);
    expect(indexes('apple')).to.eql([2, 1, 0]);
    expect(indexes('nvidia')).to.eql([]);
  });

  it('finds pocl by its version and vendor, not just its platform name', () => {
    expect(indexes('pocl')).to.eql([3]);
    expect(indexes('portable computing')).to.eql([3]);
  });

  it('works around known driver bugs only where needed', () => {
    const rusticl = fakeDevice({ platform: 'rusticl', name: 'llvmpipe' });
    expect(choice.buildOptions(rusticl)).to.equal('-D OMNIFILTER_TRIG_VIA_SINPI');
    expect(choice.buildOptions(devices[1])).to.equal('');
    expect(choice.buildOptions(devices[1], '-cl-opt-disable')).to.equal('-cl-opt-disable');
  });

  it('skips devices that are unavailable or have no compiler', () => {
    expect(indexes('rusticl')).to.eql([]);
    expect(indexes('4')).to.eql([]);
  });
});

describe('fitting filters to a device', () => {
  const blur = gpu.plan('blur', 400, 300, {});
  const swirl = gpu.plan('swirl', 400, 300, {});

  it('measures what a plan needs', () => {
    const needs = choice.planNeeds(blur, 400, 300);
    expect(needs.largestBuffer).to.equal(400 * 300 * 4);
    expect(needs.totalBytes).to.be.at.least(3 * 400 * 300 * 4);
    expect(needs.usesImages).to.equal(false);
    const textured = choice.planNeeds(swirl, 400, 300);
    expect(textured.usesImages).to.equal(true);
    expect(textured.largestImage).to.eql([400, 300]);
  });

  it('runs at full size when the plan fits', () => {
    expect(choice.fitScale(choice.planNeeds(blur, 400, 300), fakeDevice())).to.equal(1);
  });

  it('scales down so the largest buffer fits a small allocation limit', () => {
    const device = fakeDevice({ maxAllocBytes: 100 * 1000 });
    const scale = choice.fitScale(choice.planNeeds(blur, 400, 300), device);
    expect(scale).to.be.below(1);
    const w = Math.floor(400 * scale);
    const h = Math.floor(300 * scale);
    expect(choice.fitScale(choice.planNeeds(gpu.plan('blur', w, h, {}), w, h), device)).to.equal(1);
  });

  it('scales down so the total fits the device memory', () => {
    const device = fakeDevice({ globalMemBytes: 400 * 1000 });
    expect(choice.fitScale(choice.planNeeds(blur, 400, 300), device)).to.be.below(1);
  });

  it('scales textures down to the largest image the device allows', () => {
    const device = fakeDevice({ image2dMaxWidth: 200, image2dMaxHeight: 200 });
    expect(choice.fitScale(choice.planNeeds(swirl, 400, 300), device)).to.equal(0.5);
    // Filters without textures don't care.
    expect(choice.fitScale(choice.planNeeds(blur, 400, 300), device)).to.equal(1);
  });

  it('reports texture filters as unsupported on a device without images', () => {
    const device = fakeDevice({ name: 'No Images', imageSupport: false });
    const needs = choice.planNeeds(swirl, 400, 300);
    expect(choice.fitScale(needs, device)).to.equal(0);
    expect(choice.unsupportedReason(needs, device)).to.include('No Images');
    expect(choice.unsupportedReason(choice.planNeeds(blur, 400, 300), device)).to.equal(null);
  });
});

describe('the real device', function() {
  this.timeout(30000);

  // With the WebGPU backend, setting up the device is asynchronous.
  before(() => gpu.ready());

  it('is listed, chosen and described', () => {
    const devices = gpu.devices();
    expect(devices.length).to.be.at.least(1);
    const info = gpu.deviceInfo();
    const listed = devices.find((d) => d.index === info.index);
    expect(listed.name).to.equal(info.name);
    for (const field of ['type', 'version', 'maxAllocBytes', 'globalMemBytes', 'maxWorkGroupSize', 'maxWorkItemSizes']) {
      expect(info, field).to.have.property(field);
    }
    expect(info.skipped).to.be.an('array');
  });

  it('runs a texture filter on an image wider than the device allows', function() {
    const info = gpu.deviceInfo();
    if (!info.imageSupport) this.skip();
    const width = info.image2dMaxWidth + 8;
    const height = 4;
    return gpu.apply('swirl', ref.randomImage(width, height, 5), width, height, {})
      .then((out) => expect(out.length).to.equal(width * height * 4));
  });

  it('shrinks a work-group request that is too large for the device', () => {
    // 32x32 RGBA is 4096 bytes, the same as the histogram's 1024 counters,
    // so the histogram buffer can be the plan's output.
    const size = 32;
    const src = ref.randomImage(size, size, 9);
    const plan = new Plan(size, size);
    const hist = plan.buffer(4096, { zero: true });
    // Far more work-items per group than any device allows, in 2 groups.
    plan.pass('histogram', [buf('src'), buf(hist), int(size * size)], { global: [2 * 65536], local: [65536] });
    plan.current = hist;
    return gpu.runPlan(src, size, size, plan).then((out) => {
      const counts = new Int32Array(out.buffer, out.byteOffset, 1024);
      const expected = new Int32Array(1024);
      for (let p = 0; p < size * size; p++) {
        if (!src[p * 4 + 3]) continue; // transparent pixels aren't counted
        expected[src[p * 4]]++;
        expected[256 + src[p * 4 + 1]]++;
        expected[512 + src[p * 4 + 2]]++;
      }
      expect(Array.from(counts.slice(0, 768))).to.eql(Array.from(expected.slice(0, 768)));
    });
  });
});

describe('when the device fails', function() {
  this.timeout(60000);
  const native = require(__dirname + '/../lib/native');
  const stack = require(__dirname + '/../lib/stack');
  const pixels = Buffer.from([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255]);
  const saved = {};

  before(function() {
    // These replace the OpenCL addon's calls.
    if (gpu.backend !== 'opencl') this.skip();
    return gpu.ready();
  });
  beforeEach(() => Object.assign(saved, { filter: native.filter, init: native.init }));
  afterEach(() => {
    Object.assign(native, saved);
    delete process.env.OMNIFILTER_GPU_TIMEOUT_S;
  });

  it('sets a device that was reset up again for the next filter', async () => {
    var inits = 0;
    native.init = function() {
      inits++;
      return saved.init.apply(this, arguments);
    };
    native.filter = () => Promise.reject(new Error('clFinish(invert) failed (OpenCL error -36)'));
    const err = await gpu.apply('invert', pixels, 2, 2, {}).catch((e) => e);
    expect(err.code).to.equal('NO_DEVICE');
    expect(err.message).to.match(/stopped working/);
    native.filter = saved.filter;
    const out = await gpu.apply('invert', pixels, 2, 2, {});
    expect(inits).to.equal(1);
    expect(Array.from(out.slice(0, 4))).to.eql([245, 235, 225, 255]);
  });

  it('gives up on a filter that never finishes, says so, and carries on once it does', async () => {
    process.env.OMNIFILTER_GPU_TIMEOUT_S = '0.05';
    var finish;
    native.filter = () => new Promise((resolve) => { finish = resolve; });
    const err = await gpu.apply('invert', pixels, 2, 2, {}).catch((e) => e);
    expect(err.message).to.match(/took too long/);
    expect(gpu.health()).to.equal('stuck');
    // Meanwhile the next one fails at once.
    const next = await gpu.apply('invert', pixels, 2, 2, {}).catch((e) => e);
    expect(next.message).to.match(/has not finished a filter it started/);
    finish(Buffer.from(pixels));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(gpu.health()).to.not.equal('stuck');
    native.filter = saved.filter;
    delete process.env.OMNIFILTER_GPU_TIMEOUT_S;
    expect(Array.from((await gpu.apply('invert', pixels, 2, 2, {})).slice(0, 4))).to.eql([245, 235, 225, 255]);
  });

  it('turns away a stack it couldn\'t blend before filtering anything', async () => {
    const check = gpu.checkPlan;
    const apply = gpu.apply;
    var applied = 0;
    gpu.checkPlan = () => {
      throw Object.assign(new Error('too large to blend'), { code: 'UNSUPPORTED', status: 400 });
    };
    gpu.apply = function() {
      applied++;
      return apply.apply(this, arguments);
    };
    try {
      const layers = stack.normalizeStack([{ tOption: 'invert' }, { tOption: 'sepia', blend: 'multiply' }]);
      const err = await stack.applyStack(layers, pixels, 2, 2).catch((e) => e);
      expect(err.message).to.equal('too large to blend');
      expect(applied).to.equal(0);
    } finally {
      gpu.checkPlan = check;
      gpu.apply = apply;
    }
  });
});

describe('detecting modern vs legacy systems', () => {
  it('distinguishes legacy macOS 12 (Darwin 21) from modern macOS, Linux and Windows', () => {
    expect(system.darwinMajor('darwin', '21.6.0')).to.equal(21);
    expect(system.darwinMajor('darwin', '23.4.0')).to.equal(23);
    expect(system.darwinMajor('linux', '6.8.0')).to.equal(null);
    expect(system.darwinMajor('win32', '10.0.26100')).to.equal(null);

    expect(system.isLegacyMac('darwin', '21.6.0')).to.equal(true);
    expect(system.isLegacyMac('darwin', '22.1.0')).to.equal(false);
    expect(system.isLegacyMac('linux', '6.8.0')).to.equal(false);
    expect(system.isLegacyMac('win32', '10.0.26100')).to.equal(false);

    expect(system.supportsNativeSass('darwin', '21.6.0')).to.equal(false);
    expect(system.supportsNativeSass('darwin', '22.6.0')).to.equal(false);
    expect(system.supportsNativeSass('darwin', '23.0.0')).to.equal(true);
    expect(system.supportsNativeSass('linux', '6.8.0')).to.equal(true);
    expect(system.supportsNativeSass('win32', '10.0.26100')).to.equal(true);
  });

  it('checks whether the installed Dawn (webgpu) binary supports the current OS', () => {
    const installed = () => '/node_modules/webgpu/index.js';
    const missing = () => {
      throw new Error('Cannot find module webgpu');
    };
    expect(system.supportsDawn({ resolve: missing, platform: 'linux', release: '6.8.0' })).to.equal(false);
    expect(system.supportsDawn({
      resolve: installed,
      platform: 'darwin',
      release: '21.6.0',
      version: '0.3.8'
    })).to.equal(false);
    expect(system.supportsDawn({
      resolve: installed,
      platform: 'darwin',
      release: '21.6.0',
      version: '0.2.0'
    })).to.equal(true);
    expect(system.supportsDawn({
      resolve: installed,
      platform: 'darwin',
      release: '25.0.0',
      version: '0.3.8'
    })).to.equal(true);
    expect(system.supportsDawn({
      resolve: installed,
      platform: 'darwin',
      release: '21.6.0',
      version: ''
    })).to.equal(false);
    expect(system.supportsDawn({
      resolve: installed,
      platform: 'win32',
      release: '10.0.26100',
      version: '0.3.8'
    })).to.equal(true);
  });

  it('chooses OpenCL when available and falls back to WebGPU on modern systems without OpenCL', () => {
    expect(system.selectBackend({}, { hasOpenCL: () => true, hasWebGPU: () => true })).to.equal('opencl');
    expect(system.selectBackend({}, { hasOpenCL: () => false, hasWebGPU: () => true })).to.equal('webgpu');
    expect(system.selectBackend({ OMNIFILTER_BACKEND: 'auto' }, {
      hasOpenCL: () => false,
      hasWebGPU: () => true
    })).to.equal('webgpu');
    expect(system.selectBackend({}, { hasOpenCL: () => false, hasWebGPU: () => false })).to.equal('opencl');
    expect(system.selectBackend({ OMNIFILTER_BACKEND: 'webgpu' }, {
      hasOpenCL: () => true,
      hasWebGPU: () => false
    })).to.equal('webgpu');
    expect(system.selectBackend({ OMNIFILTER_BACKEND: 'opencl' }, {
      hasOpenCL: () => false,
      hasWebGPU: () => true
    })).to.equal('opencl');
    expect(() => system.selectBackend({ OMNIFILTER_BACKEND: 'cuda' })).to.throw(/OMNIFILTER_BACKEND/);
  });

  it('picks hardware ONNX Runtime execution providers on modern systems and CPU on legacy macOS', () => {
    const fakeOrt = {
      listSupportedBackends: () => [
        { name: 'cpu', bundled: true },
        { name: 'dml', bundled: true },
        { name: 'coreml', bundled: true }
      ]
    };
    expect(system.ortExecutionProviders(fakeOrt, {
      platform: 'win32',
      release: '10.0.26100',
      env: {}
    })).to.eql(['dml', 'coreml', 'cpu']);
    expect(system.ortExecutionProviders(fakeOrt, {
      platform: 'darwin',
      release: '21.6.0',
      env: {}
    })).to.eql(['cpu']);
    expect(system.ortExecutionProviders(fakeOrt, {
      platform: 'linux',
      release: '6.8.0',
      env: { OMNIFILTER_ORT_PROVIDERS: 'cuda, cpu' }
    })).to.eql(['cuda', 'cpu']);
    expect(system.ortExecutionProviders({}, { env: {} })).to.equal(null);
  });

  it('falls back to the CPU execution provider if a hardware provider fails to initialise', async () => {
    const realOrt = neural.ort;
    const seenOptions = [];
    neural.resetProviderFallback();
    neural.ort = {
      listSupportedBackends: () => [{ name: 'cpu', bundled: true }, { name: 'dml', bundled: true }],
      InferenceSession: {
        create: (bytes, opts) => {
          seenOptions.push(opts);
          if (opts.executionProviders && opts.executionProviders[0] === 'dml') {
            return Promise.reject(new Error('DML device init failed'));
          }
          return Promise.resolve({ provider: 'cpu' });
        }
      }
    };
    try {
      const modern = { platform: 'win32', release: '10.0.26100', env: {} };
      const s = await neural.createSession(Buffer.alloc(0), modern);
      expect(s).to.eql({ provider: 'cpu' });
      expect(seenOptions).to.eql([
        { executionProviders: ['dml', 'cpu'], logSeverityLevel: 3 },
        { executionProviders: ['cpu'], logSeverityLevel: 3 }
      ]);
      // Once fallen back, subsequent calls go straight to CPU until reset.
      await neural.createSession(Buffer.alloc(0), modern);
      expect(seenOptions[2]).to.eql({ executionProviders: ['cpu'], logSeverityLevel: 3 });
    } finally {
      neural.ort = realOrt;
      neural.resetProviderFallback();
    }
  });
});

describe('rate limiting and WebGPU engine safety', () => {
  const EventEmitter = require('events');
  const rateLimit = require(__dirname + '/../lib/rate_limit');
  const { GpuEngine } = require(__dirname + '/../lib/webgpu/engine');

  it('reserves tokens immediately for conditional limiters and refunds non-matching replies', () => {
    const limiter = rateLimit({
      perMinute: 1,
      burst: 2,
      counts: (res) => res.statusCode === 200
    });
    const makeRes = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      res.set = (k, v) => { res.headers[k] = v; };
      res.status = (code) => {
        res.statusCode = code;
        return { json: (body) => { res.body = body; } };
      };
      return res;
    };
    const req = { ip: '127.0.0.1' };
    var passed = 0;
    const r1 = makeRes();
    const r2 = makeRes();
    const r3 = makeRes();
    limiter(req, r1, () => { passed++; });
    limiter(req, r2, () => { passed++; });
    // A 3rd concurrent request cannot slip past burst=2 while r1/r2 are in flight.
    limiter(req, r3, () => { passed++; });
    expect(passed).to.equal(2);
    expect(r3.statusCode).to.equal(429);

    // Non-matching response refunds its token (e.g. 409 duplicate signup).
    r1.statusCode = 409;
    r1.emit('finish');
    const r4 = makeRes();
    limiter(req, r4, () => { passed++; });
    expect(passed).to.equal(3);

    // Premature disconnect before finish does not refund.
    r2.emit('close');
    const r5 = makeRes();
    limiter(req, r5, () => { passed++; });
    expect(passed).to.equal(3);
    expect(r5.statusCode).to.equal(429);
  });

  it('destroys allocated GPUBuffers when a plan throws mid-run and copies extras outputs correctly', () => {
    const destroyed = [];
    const copies = [];
    const device = {
      lost: new Promise(() => {}),
      createBuffer: (desc) => {
        const buf = { size: desc.size, destroyed: false, destroy() { this.destroyed = true; destroyed.push(this); } };
        return buf;
      },
      createCommandEncoder: () => ({
        copyBufferToBuffer: (src, so, dst, doff, size) => copies.push({ src: src, dst: dst, size: size }),
        finish: () => ({})
      }),
      queue: { writeBuffer: () => {}, submit: () => {} }
    };
    const engine = new GpuEngine(device, { vendor: 'test', architecture: '', description: '', fallback: false });
    const src = { buffer: { size: 16, destroy() { throw new Error('src must not be destroyed'); } }, width: 2, height: 2 };
    const badPlan = {
      buffers: [{ name: 'b0', bytes: 16 }],
      passes: [{ kernel: 'no_such_kernel', args: [] }],
      output: 'b0'
    };
    expect(() => engine.run(badPlan, src)).to.throw(/no_such_kernel/);
    expect(destroyed.length).to.equal(1);

    const extra = { buffer: { size: 32, tag: 'extra' }, width: 2, height: 4 };
    const noopExtra = { buffers: [], passes: [], output: 'base' };
    const out = engine.run(noopExtra, src, { base: extra });
    expect(copies[0].src).to.equal(extra.buffer);
    expect(copies[0].size).to.equal(32);
    expect(out.buffer.size).to.equal(32);
  });
});
