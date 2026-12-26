// Load only through lazy.ts: reveal.js must stay out of the main bundle (scripts/check-bundle-size.mjs).
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import "reveal.js/reveal.css";
import "./present.css";
import { useAuthConfig } from "@/api/authConfig";
import { useHistoryLocationKey, useRealLocation } from "@/lib/real-location";
import { useTheme } from "@/theme";
import { frameRunContextOf, startDeck, type DeckController, type DeckEnv, type DeckFrameRun, type PresentationSource } from "./controller";
import { createHashWriter, type HashWriter } from "./hash-writer";
import { usePresentationShell } from "./PresentationShell";
import { PRESENT_SEARCH } from "./present-url";

/** #229: the latest values go into refs and the lifecycle belongs to controller.ts. Does not start until search is normalized to `?present`. */
export type PresentationOverlayProps = PresentationSource;

export default function PresentationOverlay(props: PresentationOverlayProps) {
  const { t } = useTranslation();
  const shell = usePresentationShell();
  const { resolvedTheme } = useTheme();
  const queryClient = useQueryClient();
  const location = useLocation();
  const realLocation = useRealLocation();
  const navigate = useNavigate();
  const readHistoryKey = useHistoryLocationKey();
  const hostRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<DeckController | null>(null);

  const [frameRunSettingWanted, setFrameRunSettingWanted] = useState(false);
  const authConfig = useAuthConfig({ enabled: frameRunSettingWanted });
  // Only a successful answer counts: a cached value whose refetch failed is unknown, and unknown never runs.
  const frameRun: DeckFrameRun = { context: frameRunContextOf(props.variant), policy: authConfig.isSuccess ? authConfig.data.frameScripts : undefined };

  const envRef = useRef<DeckEnv | null>(null);
  envRef.current = {
    source: props,
    shell,
    theme: resolvedTheme,
    t: (key, values) => t(key, values),
    queryClient,
    hash: location.hash,
    frameRun,
    wantFrameRunSetting: () => setFrameRunSettingWanted(true),
  };
  const routerRef = useRef({ location, realLocation, navigate, readHistoryKey });
  routerRef.current = { location, realLocation, navigate, readHistoryKey };

  const hashWriterRef = useRef<HashWriter | null>(null);
  if (hashWriterRef.current === null) {
    hashWriterRef.current = createHashWriter({
      latest: () => routerRef.current.location,
      currentKey: () => (routerRef.current.realLocation ?? routerRef.current.location).key,
      historyKey: () => routerRef.current.readHistoryKey(),
      navigate: (to, options) => void routerRef.current.navigate(to, options),
    });
  }

  useEffect(() => {
    hashWriterRef.current?.flush();
  }, [location]);

  const routerReady = location.search === PRESENT_SEARCH;
  useEffect(() => {
    const host = hostRef.current;
    const hashWriter = hashWriterRef.current;
    if (!routerReady || !host || !hashWriter) return;
    const controller = startDeck(host, () => envRef.current!, hashWriter);
    controllerRef.current = controller;
    return () => {
      controllerRef.current = null;
      controller.dispose();
    };
  }, [routerReady]);

  useEffect(() => {
    controllerRef.current?.sourceChanged();
  }, [props.doc, props.title]);

  useEffect(() => {
    controllerRef.current?.themeChanged();
  }, [resolvedTheme]);

  useEffect(() => {
    controllerRef.current?.frameRunChanged();
  }, [frameRun.context, frameRun.policy]);

  return <div ref={hostRef} className="kn-present absolute inset-0" />;
}
