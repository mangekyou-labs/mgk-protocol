import { TraderProfile } from '@/components/arena/TraderProfile';

export default async function TraderProfilePage({ params }: { params: Promise<{ wallet: string }> }) {
  const { wallet } = await params;
  return <TraderProfile wallet={wallet} />;
}
