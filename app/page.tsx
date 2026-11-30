"use client";
import { CursorContextProvider } from "@/components/CursorContext";
import Cursor from "@/components/CustomCursorComp";
import HeroSection from "@/components/home/hero";
import Stack from "@/components/home/stack";
import WorkSection from "@/components/home/works";
import dynamic from "next/dynamic";

const MascotBadge = dynamic(() => import("@/components/home/mascot-badge"), { ssr: false });

export default function Home() {
  return (
    <>
      {/* Hero Section - Fullscreen 3D */}
      <HeroSection />

      <WorkSection columns={2} isHome={true} />
      <Stack />
      <MascotBadge />
    </>
  );
}
