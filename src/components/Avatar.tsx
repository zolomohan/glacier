import { useState } from 'react';
import { Icon } from './Icon';
import { api, errorText, type AccountInfo } from '../lib/api';
import { toastError } from '../lib/toasts';

/** Google hands out its pictures at any size asked for in the address. */
const sized = (url: string, px: number) => url.replace(/=s\d+(-c)?$/, `=s${px}$1`);

/** An account's picture, or its initials when it has none or it won't load. */
export function Avatar({ account, size }: { account: AccountInfo; size: number }) {
  const { picture_url: url } = account;
  const [broken, setBroken] = useState<string | null>(null);
  const name = account.display_name?.trim() || account.email;
  return (
    <span className="account-avatar" style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.4)) }} aria-hidden>
      {url && url !== broken ? (
        <img src={sized(url, size * 2)} alt="" draggable={false} referrerPolicy="no-referrer" onError={() => setBroken(url)} />
      ) : (
        name.slice(0, size < 20 ? 1 : 2).toUpperCase()
      )}
    </span>
  );
}

const PICTURE_PX = 160;

/** The middle square of a picture, small enough to keep with the account. */
async function shrink(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode().catch(() => {
      throw new Error("That file isn't a picture pgeon can open.");
    });
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = PICTURE_PX;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, PICTURE_PX, PICTURE_PX);
    ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, PICTURE_PX, PICTURE_PX);
    return canvas.toDataURL('image/jpeg', 0.88);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * An account's picture. Gmail's comes from Google; iCloud gives other apps
 * none, so there the user can press it to choose one.
 */
export function AccountPicture({
  account,
  size,
  onChanged,
}: {
  account: AccountInfo;
  size: number;
  onChanged: (picture: string) => void;
}) {
  if (account.provider !== 'icloud') return <Avatar account={account} size={size} />;
  const choose = async (file: File | undefined) => {
    if (!file) return;
    try {
      const picture = await shrink(file);
      await api.setAccountPicture(account.email, picture);
      onChanged(picture);
    } catch (e) {
      toastError(errorText(e));
    }
  };
  return (
    <label className="account-picture" data-tip="Choose a picture">
      <Avatar account={account} size={size} />
      <span className="account-picture-edit">
        <Icon name="pencil" size={Math.round(size * 0.36)} strokeWidth={2.2} />
      </span>
      <input
        type="file"
        accept="image/*"
        aria-label={`Choose a picture for ${account.email}`}
        onChange={(e) => {
          void choose(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
    </label>
  );
}
