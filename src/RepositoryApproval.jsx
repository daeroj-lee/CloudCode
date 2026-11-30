import { useEffect, useState } from 'react';

export const isRepositoryApproval = request => ['repository_mutation', 'forge_mutation'].includes(request?.action);

export default function RepositoryApproval() {
  const [requests, setRequests] = useState([]), [error, setError] = useState('');
  useEffect(() => globalThis.cloudCodeDesktop?.onAgentApprovalRequired?.(request => {
    if (isRepositoryApproval(request)) setRequests(current => [...current.filter(item => item.id !== request.id), request]);
  }), []);
  const request = requests[0];
  useEffect(() => {
    if (!request?.expiresAt) return undefined;
    const timer = setTimeout(() => setRequests(current => current.filter(item => item.id !== request.id)), Math.max(0, request.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [request]);
  if (!request) return null;
  const respond = async approved => {
    try {
      await globalThis.cloudCodeDesktop.respondToAgentApproval(request.id, approved);
      setRequests(current => current.filter(item => item.id !== request.id)); setError('');
    } catch (failure) { setError(failure.message); }
  };
  return <div className="consult-overlay" style={{ zIndex: 10000 }}>
    <section className="workspace-dialog" role="alertdialog" aria-modal="true" aria-label="Repository action approval">
      <h3>Approve repository action</h3>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-xs">{request.command || request.summary}</pre>
      <p>Only the action shown above will be approved.</p>
      {error && <p role="alert">{error}</p>}
      <div className="workspace-dialog-actions"><button onClick={() => void respond(false)}>Reject</button><button onClick={() => void respond(true)}>Approve</button></div>
    </section>
  </div>;
}
