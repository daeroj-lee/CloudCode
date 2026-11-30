export function companionLayout(anchor, settings, expanded, area, previousSide) {
  const padding = 7, gap = 12;
  const isCat = settings.character === 'orange-cat';
  const artHeight = 160, statusDrop = isCat ? 50 : 0, baseHeight = artHeight + statusDrop;
  const scale = Math.min(settings.scale * (isCat ? .7 : 1), (area.width - padding * 2) / 140, (area.height - padding * 2) / baseHeight);
  const petWidth = Math.ceil(140 * scale), petArtHeight = Math.ceil(artHeight * scale), petHeight = Math.ceil(baseHeight * scale);
  const statusDropHeight = petHeight - petArtHeight;
  const clamp = (value, min, max) => Math.round(Math.max(min, Math.min(value, max)));
  const right = clamp(anchor.x, area.x + padding + petWidth, area.x + area.width - padding);
  const bottom = clamp(anchor.y, area.y + padding + petArtHeight, area.y + area.height - padding - statusDropHeight);
  const pet = { x: right - petWidth, y: bottom - petArtHeight, width: petWidth, height: petHeight, scale, baseHeight };
  const frameBottom = pet.y + pet.height;
  let chat = null, side = previousSide || 'above';
  if (expanded) {
    const above = pet.y - area.y - padding - gap;
    const below = area.y + area.height - padding - frameBottom - gap;
    const desiredHeight = Math.min(400, area.height - padding * 2);
    if (previousSide === 'above' && above >= Math.min(desiredHeight, below) - 24) side = 'above';
    else if (previousSide === 'below' && below >= Math.min(desiredHeight, above) - 24) side = 'below';
    else side = above >= desiredHeight || above >= below ? 'above' : 'below';
    const available = Math.max(0, side === 'above' ? above : below);
    const width = Math.min(366, area.width - padding * 2);
    const height = Math.min(desiredHeight, available);
    chat = { x: clamp(right - width, area.x + padding, area.x + area.width - padding - width),
      y: side === 'above' ? pet.y - gap - height : frameBottom + gap, width, height };
  }
  const x = Math.min(pet.x, chat?.x ?? pet.x) - padding;
  const y = Math.min(pet.y, chat?.y ?? pet.y) - padding;
  const bounds = { x, y, width: Math.max(right, chat ? chat.x + chat.width : right) + padding - x,
    height: Math.max(frameBottom, chat ? chat.y + chat.height : frameBottom) + padding - y };
  return { anchor: { x: right, y: bottom }, bounds, side,
    pet: { ...pet, x: pet.x - x, y: pet.y - y }, chat: chat ? { ...chat, x: chat.x - x, y: chat.y - y } : null };
}
