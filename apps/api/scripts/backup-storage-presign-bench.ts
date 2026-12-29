// scripts/dev/heavy -- pnpm --filter @breeze/api exec node --import tsx scripts/backup-storage-presign-bench.ts
// Synthetic keys and static credentials. Signing is local and sends no requests.
import { createPresignBatch, presignPutObject } from '../src/services/backupStoragePresign';
import { buildS3StorageClient } from '../src/services/backupSnapshotStorage';
import { presignSnapshotObjectGet } from '../src/services/recoveryDownloadService';

const providerConfig = { bucket: 'bench-bucket', region: 'example', accessKey: 'bench', secretKey: 'bench' };
const keys = Array.from({ length: 100 }, (_, i) => `snapshots/bench/files/${i}`);

async function measure(upload: boolean, reuse: boolean) {
  const start = process.threadCpuUsage();
  const batch = reuse ? createPresignBatch(providerConfig, upload) : undefined;
  try {
    for (const key of keys) {
      if (upload) {
        // The previous PUT path constructed another client just to read the bucket.
        if (!reuse) buildS3StorageClient(providerConfig);
        await presignPutObject(providerConfig, key, 128, { mode: 'disabled' }, {
          expiresInSeconds: 300, ifNoneMatch: true,
        }, batch);
      } else {
        await presignSnapshotObjectGet({ providerConfig, key, expiresInSeconds: 300, batch });
      }
    }
  } finally {
    batch?.destroy();
  }
  const { user, system } = process.threadCpuUsage(start);
  return (user + system) / 1000;
}

function median(samples: number[]) {
  return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]!.toFixed(2);
}

for (const upload of [false, true]) {
  const before: number[] = [];
  const after: number[] = [];
  for (let i = 0; i < 10; i++) {
    const oldTime = await measure(upload, false);
    const newTime = await measure(upload, true);
    if (i > 0) {
      before.push(oldTime);
      after.push(newTime);
    }
  }
  console.log(`${upload ? 'PUT' : 'GET'} median main-thread CPU ms per 100 URLs, before ${median(before)}, after ${median(after)}`);
}
