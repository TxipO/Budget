'use client';
import dynamic from 'next/dynamic';

// Next 15 forbids `ssr: false` in Server Components (layout.tsx), so the
// client-only widgets are wrapped here.
export const Particles = dynamic(() => import('@/components/Particles'), { ssr: false });
// Not lazy: a toast fired before its chunk arrived had no listener and was lost, its «Скасувати» button with it.
export { default as ToastContainer } from '@/components/ToastContainer';
export const SessionGuard = dynamic(() => import('@/components/SessionGuard'), { ssr: false });
