export function formatDuration(milliseconds) {
 const seconds=Math.max(0,Math.floor((Number.isFinite(milliseconds)?milliseconds:0)/1000));
 if(seconds<60)return `${seconds}s`;
 const minutes=Math.floor(seconds/60);
 return minutes<60?`${minutes}m ${seconds%60}s`:`${Math.floor(minutes/60)}h ${minutes%60}m`;
}
