import { describe,it,expect } from 'vitest';
import { optionalDiagnosticStatus } from '../src/commands/doctor.js';
describe('doctor optional diagnostics',()=>{
  it('warns for optional probes in baseline doctor but fails in full mode',()=>{
    expect(optionalDiagnosticStatus(false)).toBe('warn');
    expect(optionalDiagnosticStatus(true)).toBe('fail');
  });
});
