export function sumDecimals(values: string[]): string {
  const scale = 100000000n
  const total = values.reduce((sum, value) => {
    if (!/^-?\d+(?:\.\d{1,8})?$/.test(value)) throw new Error('额度格式不正确')
    const negative = value.startsWith('-')
    const [integer = '0', fraction = ''] = (negative ? value.slice(1) : value).split('.')
    const amount = BigInt(integer) * scale + BigInt(fraction.padEnd(8, '0'))
    return sum + (negative ? -amount : amount)
  }, 0n)
  const absolute = total < 0n ? -total : total
  const fraction = (absolute % scale).toString().padStart(8, '0').replace(/0+$/, '')
  return `${total < 0n ? '-' : ''}${absolute / scale}${fraction ? `.${fraction}` : ''}`
}
