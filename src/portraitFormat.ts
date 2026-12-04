import {createContext} from 'react';

// Portraits shown in lists and small avatars ask for the smaller rendition.
export type PortraitSize = 'card' | 'thumb';
export const PortraitSizeContext = createContext<PortraitSize>('card');

const AVIF = 'data:image/avif;base64,AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAANZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAAA+gABAAAAAAAAABoAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABhdjAxAAAAAA5waXRtAAAAAAABAAAAVmlwcnAAAAA4aXBjbwAAAAxhdjFDgSACAAAAABRpc3BlAAAAAAAAAAIAAAACAAAAEHBpeGkAAAAAAwgICAAAABZpcG1hAAAAAAAAAAEAAQOBAgMAAAAibWRhdBIACgc4ADaQENBpMg0cQmLk4AAWAACQNY41';
let avif = false;
// Decoded once at load; portraits mounted before it settles keep the WebP default.
if (typeof Image !== 'undefined') {
  try {
    const probe = new Image();
    probe.onload = () => {avif = probe.width === 2 && probe.height === 2;};
    probe.src = AVIF;
  } catch {/* WebP default */}
}
export const supportsAvif = () => avif;
