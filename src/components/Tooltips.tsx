import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/** Hovered this long before a tip shows; none while moving between tips. */
const DELAY = 450;

interface Tip {
  text: string;
  key?: string;
  rect: DOMRect;
}

/**
 * Tooltips for the whole app, from one listener: a control says what it is
 * with `data-tip`, and its shortcut with `data-tip-key`.
 */
export function Tooltips() {
  const [tip, setTip] = useState<Tip | null>(null);
  const [at, setAt] = useState({ left: 0, top: 0 });
  const box = useRef<HTMLDivElement>(null);
  const showing = useRef(false);
  showing.current = tip !== null;

  useEffect(() => {
    let timer = 0;
    let target: HTMLElement | null = null;
    const hide = () => {
      window.clearTimeout(timer);
      target = null;
      setTip(null);
    };
    const onOver = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const el = (e.target as Element | null)?.closest<HTMLElement>('[data-tip]') ?? null;
      if (el === target) return;
      window.clearTimeout(timer);
      target = el;
      if (!el) return setTip(null);
      const show = () =>
        el.isConnected &&
        setTip({ text: el.dataset.tip ?? '', key: el.dataset.tipKey, rect: el.getBoundingClientRect() });
      if (showing.current) show();
      else timer = window.setTimeout(show, DELAY);
    };
    document.addEventListener('pointerover', onOver);
    document.addEventListener('pointerdown', hide);
    document.addEventListener('keydown', hide);
    window.addEventListener('blur', hide);
    return () => {
      hide();
      document.removeEventListener('pointerover', onOver);
      document.removeEventListener('pointerdown', hide);
      document.removeEventListener('keydown', hide);
      window.removeEventListener('blur', hide);
    };
  }, []);

  useEffect(() => {
    const el = box.current;
    if (!tip || !el) return;
    const { rect } = tip;
    const left = rect.left + rect.width / 2 - el.offsetWidth / 2;
    const below = rect.bottom + 8;
    setAt({
      left: Math.max(8, Math.min(left, window.innerWidth - el.offsetWidth - 8)),
      top: below + el.offsetHeight > window.innerHeight - 8 ? rect.top - 8 - el.offsetHeight : below,
    });
  }, [tip]);

  if (!tip) return null;
  return createPortal(
    <div className="tooltip" role="tooltip" ref={box} style={at}>
      {tip.text}
      {tip.key && <kbd>{tip.key}</kbd>}
    </div>,
    document.body,
  );
}
