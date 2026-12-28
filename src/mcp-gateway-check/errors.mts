import { Data, Predicate } from "effect";

export class InputError extends Data.TaggedError("InputError")<{
  readonly message: string;
}> {}

export class RpcError extends Data.TaggedError("RpcError")<{
  readonly message: string;
  readonly http?: number;
}> {}

export const formatBoundaryError = (failure: unknown): string => {
  if (Predicate.isString(failure)) return failure;
  if (Predicate.isObject(failure) && "message" in failure && Predicate.isString(failure.message)) {
    return failure.message;
  }
  return JSON.stringify(failure) ?? "unknown failure";
};
