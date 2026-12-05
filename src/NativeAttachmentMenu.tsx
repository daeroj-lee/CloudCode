import { createPortal } from 'react-dom';
import { useEffect, useId, useRef, useState } from 'react';
import { Paperclip, X } from 'lucide-react';

type Props = {
  chipHost?: HTMLElement | null;
  onOpen?: () => void;
  disabled: boolean;
  imageLoading: boolean;
  images: { name: string }[];
  files: { name: string }[];
  onImages: (files: File[]) => void;
  onFiles: (files: File[]) => void;
  removeImage: (index: number) => void;
  removeFile: (index: number) => void;
};

export default function NativeAttachmentMenu({
  chipHost, onOpen, disabled, imageLoading, images, files, onImages, onFiles, removeImage, removeFile,
}: Props) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const firstChoice = useRef<HTMLButtonElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => { if (open) firstChoice.current?.focus(); }, [open]);

  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const choose = (input: HTMLInputElement | null) => {
    close();
    input?.click();
  };

  return <div className="native-attachment-menu flex flex-wrap items-center gap-2"
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={event => { if (open && event.key === 'Escape') { event.preventDefault(); close(); } }}>
    <button ref={trigger} className="cc-btn cc-btn-secondary" type="button" aria-expanded={open && !disabled}
      aria-controls={menuId} disabled={disabled} onClick={() => { if (!open) onOpen?.(); setOpen(!open); }}>
      <Paperclip size={15} aria-hidden="true" /> Attach
    </button>
    <div id={menuId} hidden={!open || disabled} className="native-attachment-options">
      <button ref={firstChoice} type="button" className="cc-btn cc-btn-secondary" disabled={imageLoading}
        onClick={() => choose(imageInput.current)}>Images</button>
      <small>Up to two PNG, JPEG, or WebP images, 8 MiB each. Choose an image-capable model.</small>
      <button type="button" className="cc-btn cc-btn-secondary"
        onClick={() => choose(fileInput.current)}>Text or code files</button>
      <small>Up to four files, 8 KiB total.</small>
    </div>
    <input ref={imageInput} hidden aria-label="Attach images" type="file" accept="image/png,image/jpeg,image/webp"
      multiple disabled={disabled || imageLoading} onChange={event => {
        const selected = Array.from(event.currentTarget.files || []);
        event.currentTarget.value = '';
        if (selected.length) onImages(selected);
      }} />
    <input ref={fileInput} hidden aria-label="Attach text or code files" type="file" multiple disabled={disabled}
      onChange={event => {
        const selected = Array.from(event.currentTarget.files || []);
        event.currentTarget.value = '';
        if (selected.length) onFiles(selected);
      }} />
    {chipHost && createPortal(<>
    {imageLoading && <small role="status">Preparing images…</small>}
    {[{ items: images, remove: removeImage, type: 'image' }, { items: files, remove: removeFile, type: 'file' }]
      .flatMap(({ items, remove, type }) => items.map(({ name }, index) =>
        <span key={type + index} className="native-attachment-chip" title={name}>
          <span>{name}</span>
          <button type="button" disabled={disabled} onClick={() => remove(index)}
            aria-label={type === 'image' ? `Remove image ${name}` : `Remove ${name}`}><X size={14} aria-hidden="true" /></button>
        </span>
      ))}
    </>, chipHost)}
  </div>;
}
