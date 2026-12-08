export const preflightProject: string;
export const diagnosticProject: string;
export function nativeProject(): string | undefined;
export function verifyWorkerDriver(
  driverEntry: string,
  playwright: unknown,
): void;
