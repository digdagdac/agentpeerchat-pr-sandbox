export function sum(left, right) {
  if (!Number.isInteger(left) || !Number.isInteger(right)) {
    throw new TypeError('sum requires integer arguments');
  }
  return left + right;
}
