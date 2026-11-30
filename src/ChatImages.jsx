import { useEffect, useState } from 'react';
import { X } from 'lucide-react';

function ChatImage({ workspaceId, image, onRemove }) {
  const [thumbnail, setThumbnail] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState('');
  useEffect(() => {
    let active = true;
    globalThis.cloudCodeDesktop?.readImageAttachment(workspaceId, image.id, true)
      .then(result => { if (active) setThumbnail(result.dataUrl); })
      .catch(reason => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, [workspaceId, image.id]);
  useEffect(() => {
    if (!preview) return undefined;
    const close = event => { if (event.key === 'Escape') setPreview(''); };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [preview]);
  const open = async () => {
    try { setPreview((await globalThis.cloudCodeDesktop.readImageAttachment(workspaceId, image.id, false)).dataUrl); }
    catch (reason) { setError(reason.message); }
  };
  return <div className="chat-image-card">
    <button type="button" className="chat-image-preview" onClick={open} disabled={!thumbnail} title={image.name} aria-label={`Preview ${image.name}`}>
      {thumbnail ? <img src={thumbnail} alt={image.name} /> : <span>Image</span>}
      <small>{image.name}</small>
    </button>
    {onRemove && <button type="button" className="chat-image-remove" aria-label={`Remove ${image.name}`} onClick={() => onRemove(image.id)}><X size={12} /></button>}
    {error && <small className="chat-image-error" role="alert">{error}</small>}
    {preview && <div className="chat-image-overlay" role="dialog" aria-modal="true" aria-label={`Image preview: ${image.name}`} onClick={() => setPreview('')}>
      <button type="button" autoFocus aria-label="Close image preview" onClick={() => setPreview('')}><X size={18} /></button>
      <img src={preview} alt={image.name} onClick={event => event.stopPropagation()} />
    </div>}
  </div>;
}

export default function ChatImages({ workspaceId, images = [], onRemove }) {
  if (!images.length) return null;
  return <div className="chat-images" aria-label={onRemove ? 'Attached images' : 'Message images'}>
    {images.map(image => <ChatImage key={image.id} workspaceId={workspaceId} image={image} onRemove={onRemove} />)}
  </div>;
}
