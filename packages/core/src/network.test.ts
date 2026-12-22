import { afterEach, describe, expect, it } from 'vitest'
import { envFlag, envInt, requireEnv, stroopsToXlm, xlmToStroops } from './index.ts'

describe('XLM amounts', () => {
  it('converts exactly, up to 7 decimals', () => {
    expect(xlmToStroops('1')).toBe(10_000_000n)
    expect(xlmToStroops('0.05')).toBe(500_000n)
    expect(xlmToStroops('0.0000001')).toBe(1n)
    expect(xlmToStroops(' 12.5 ')).toBe(125_000_000n)
    expect(xlmToStroops(0.1)).toBe(1_000_000n)
    expect(xlmToStroops('922337203685.4775807')).toBe(9_223_372_036_854_775_807n)
    expect(stroopsToXlm(xlmToStroops('3.0100000'))).toBe('3.01')
  })

  it('refuses an amount finer than a stroop instead of cutting it short, but allows extra zeros', () => {
    expect(() => xlmToStroops('0.00000019')).toThrow(/at most 7 decimals/)
    expect(() => xlmToStroops('1.123456789')).toThrow(/at most 7 decimals/)
    expect(xlmToStroops('1.100000000000')).toBe(11_000_000n)
    expect(xlmToStroops('0.000000100')).toBe(1n)
  })

  it('refuses anything that is not a plain amount', () => {
    for (const bad of ['', '.', '1.', '.5', '-1', '+1', '1,5', '1.2.3', '1e3', '0x10', 'abc', '1 000', NaN, Infinity, 1e-7]) {
      expect(() => xlmToStroops(bad as string), String(bad)).toThrow(/Bad XLM amount/)
    }
  })
})

describe('settings from the environment', () => {
  const NAME = 'MARKET_TEST_SETTING'
  afterEach(() => delete process.env[NAME])

  it('a number must be a whole number in range: a typo is an error, never NaN', () => {
    expect(envInt(NAME, 60)).toBe(60)
    process.env[NAME] = ''
    expect(envInt(NAME, 60)).toBe(60)
    process.env[NAME] = ' 30 '
    expect(envInt(NAME, 60)).toBe(30)
    for (const bad of ['60s', '1.5', '-1', 'NaN', '1e3', '0x10', '99999999999999999999']) {
      process.env[NAME] = bad
      expect(() => envInt(NAME, 60), bad).toThrow(/MARKET_TEST_SETTING must be a whole number/)
    }
    process.env[NAME] = '0'
    expect(() => envInt(NAME, 60, { min: 1 })).toThrow(/from 1/)
  })

  it('a flag must be yes or no', () => {
    expect(envFlag(NAME, true)).toBe(true)
    process.env[NAME] = 'off'
    expect(envFlag(NAME, true)).toBe(false)
    process.env[NAME] = 'True'
    expect(envFlag(NAME, false)).toBe(true)
    process.env[NAME] = 'maybe'
    expect(() => envFlag(NAME, false)).toThrow(/true or false/)
  })

  it('a required value is trimmed and may not be blank', () => {
    expect(() => requireEnv(NAME)).toThrow('Missing MARKET_TEST_SETTING')
    process.env[NAME] = '   '
    expect(() => requireEnv(NAME)).toThrow('Missing MARKET_TEST_SETTING')
    process.env[NAME] = ' S123\n'
    expect(requireEnv(NAME)).toBe('S123')
  })
})
