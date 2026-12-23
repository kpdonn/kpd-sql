/** Flattens intersections and mapped types so hovers and errors show plain objects. */
export type Simplify<T> = { [K in keyof T]: T[K] } & {}

export type UnionToIntersection<U> = (
  U extends unknown ? (arg: U) => void : never
) extends (arg: infer I) => void
  ? I
  : never

/**
 * `null` if `T` admits null, otherwise `never`.
 *
 * Written as an intersection rather than `null extends T ? null : never` so
 * that the compiler can see it is covariant in `T`; the conditional form is
 * opaque to variance checking while `T` is still generic.
 */
export type NullOf<T> = T & null

/** True when `T` is a union of two or more members. */
export type IsUnion<T, U = T> = [T] extends [never]
  ? false
  : T extends unknown
    ? [U] extends [T]
      ? false
      : true
    : never

/**
 * Replaces the listed properties of `S`.
 *
 * The trailing `& {}` changes nothing about the type; it stops the compiler
 * from printing it as `Assign<Assign<Assign<…>>>` in errors and hovers.
 */
export type Assign<S, U> = { [K in keyof S]: K extends keyof U ? U[K] : S[K] } & {}
