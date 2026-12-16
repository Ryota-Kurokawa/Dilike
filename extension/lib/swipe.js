export const THRESHOLD = 80; // 切り替えに必要な横移動量
export const IDLE_MS = 120; // これだけ途切れたら別のスワイプとみなす

/**
 * 横方向のホイール量を受け取り、{ step, offset } を返す。
 * step は切り替えるべきときだけ 1 か -1。offset は切り替え前の移動量で、切り替え後の慣性の間は null。
 * トラックパッドは指を離した後も慣性で値を送り続けるため、1 回のスワイプで何度も切り替わらないようにする。
 */
export function createSwipe() {
  let sum = 0;
  let last = -Infinity;
  let fired = 0; // 切り替え済みの向き
  let peak = 0;
  let low = Infinity; // 慣性が弱まり始めてからの最小値

  const reset = () => {
    sum = 0;
    fired = 0;
    peak = 0;
    low = Infinity;
  };

  return (delta, now) => {
    if (now - last > IDLE_MS) reset();
    last = now;
    const size = Math.abs(delta);
    if (fired) {
      peak = Math.max(peak, size);
      if (size < peak / 2) low = Math.min(low, size);
      // 弱まった慣性が再び強まるか、逆向きに動いたら、新しいスワイプの始まり
      const again = size > low * 2 && size > low + 8;
      const reversed = Math.sign(delta) === -fired && size > 8;
      if (!again && !reversed) return { step: 0, offset: null };
      reset();
    }
    sum += delta;
    if (Math.abs(sum) < THRESHOLD) return { step: 0, offset: sum };
    fired = Math.sign(sum);
    peak = size;
    return { step: fired, offset: fired * THRESHOLD };
  };
}
