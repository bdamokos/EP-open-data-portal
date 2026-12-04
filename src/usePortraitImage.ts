import {useContext, useLayoutEffect, useRef, useState} from 'react';
import {versionedPortraitUrl} from '../server/portrait-version.mjs';
import {PortraitSizeContext, supportsAvif, type PortraitSize} from './portraitFormat';

type State = {url: string; phase: 'loading'|'loaded'|'error'};

export function usePortraitImage(url: string, fallback: string, lazy = true, size?: PortraitSize) {
  const imageRef = useRef<HTMLImageElement>(null);
  const inherited = useContext(PortraitSizeContext);
  // The format is fixed per mount so a late AVIF probe never changes a loading image.
  const [avif] = useState(supportsAvif);
  const source = versionedPortraitUrl(url, {size: size ?? inherited, avif});
  const [state, setState] = useState<State>({url, phase: 'loading'});
  const phase = state.url === url ? state.phase : 'loading';

  useLayoutEffect(() => {
    // Native images can complete from the browser cache before effects run.
    const loaded = imageRef.current?.complete && (imageRef.current?.naturalWidth || 0) > 0;
    const nextPhase = loaded ? 'loaded' : 'loading';
    setState(previous => previous.url === url && previous.phase === nextPhase ? previous : {url, phase: nextPhase});
  }, [url, source]);

  return {
    imageRef,
    src: phase === 'error' ? fallback : source,
    loading: lazy ? 'lazy' : 'eager',
    status: phase,
    onLoad: () => {if (phase !== 'error') setState({url, phase: 'loaded'});},
    // Native errors do not expose Retry-After. Do not automatically re-request
    // a failed image and risk ignoring an upstream admission cooldown.
    onError: () => {if (phase !== 'error') setState({url, phase: 'error'});},
  } as const;
}
