// 供 E2E 量測案例使用的型別；其餘函數只由 Node 工具與其測試呼叫。
export const FULL_MINUTES: number
export const FULL_CYCLES: number
export function containerUsage(id: string): { cpuUs: number; memoryMiB: number }
