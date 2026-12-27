/**
 * Returns the only way for a program to stop once it has begun its work. It lets
 * `work` finish, but not for longer than `maxMs`. Whatever else goes wrong in the
 * meantime can't cut that short, or change the exit code.
 */
export function finisher(
  work: () => Promise<void> | undefined,
  maxMs: number,
  exit: (code: number) => void = process.exit,
): (code?: number) => void {
  let isFinishing = false;
  return (code = 0) => {
    if (isFinishing) return;
    isFinishing = true;
    const timer = setTimeout(() => exit(code), maxMs);
    const done = () => {
      clearTimeout(timer);
      exit(code);
    };
    Promise.resolve(work()).then(done, done);
  };
}
