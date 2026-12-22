export function cadenceExit(text: string) {
  return /^(?:(?:退出|关闭)\s*cadence(?:\s*模式)?|exit\s+cadence(?:\s+mode)?)[。.!！]?$/iu.test(
    text.trim(),
  );
}
