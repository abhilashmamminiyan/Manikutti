import type { Metadata } from 'next';
import Saving365View from '@/components/Saving365View';

export const metadata: Metadata = {
  title: 'Saving 365 Challenge — Manikutti',
  description:
    'Save ₹1 to ₹365 across the year (₹66,795 goal) with salary-day suggestions, progress tracking, daily reminders, and WhatsApp sharing.',
};

export default function Saving365Page() {
  return <Saving365View />;
}
