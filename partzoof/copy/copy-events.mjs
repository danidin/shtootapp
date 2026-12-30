// Copies every event of shtootapp-events from the old broker to the new cluster, in order, keeping each record's key,
// value, timestamp and headers (ozen uses the timestamp; nothing uses offsets). Then reads the cluster back and checks
// that every record matches. Run while nothing writes to either (CLUSTER.md step 5):
//   node copy-events.mjs <old brokers> <cluster brokers>
// The cluster's topic must exist and be empty.
import confluentKafka from '@confluentinc/kafka-javascript';

const { Kafka } = confluentKafka.KafkaJS;
const topic = 'shtootapp-events';
const [from, to] = process.argv.slice(2);
if (!from || !to) {
  console.error('Usage: node copy-events.mjs <old brokers> <cluster brokers>');
  process.exit(1);
}

const kafkaFor = (brokers) => new Kafka({ kafkaJS: { brokers: brokers.split(','), logLevel: confluentKafka.KafkaJS.logLevel.ERROR } });

const endOf = async (kafka) => {
  const admin = kafka.admin();
  await admin.connect();
  const offsets = await admin.fetchTopicOffsets(topic);
  await admin.disconnect();
  if (offsets.length !== 1) throw new Error(`${topic} has ${offsets.length} partitions, expected 1`);
  return Number(offsets[0].high);
};

// Every record, in order.
const readAll = async (kafka) => {
  const end = await endOf(kafka);
  const records = [];
  if (end === 0) return records;
  const consumer = kafka.consumer({ kafkaJS: { groupId: `partzoof-copy-${Math.random()}`, fromBeginning: true } });
  await consumer.connect();
  await consumer.subscribe({ topic });
  await new Promise((resolve, reject) => {
    consumer.run({
      eachMessage: async ({ message }) => {
        records.push({
          key: message.key,
          value: message.value,
          timestamp: message.timestamp,
          headers: message.headers && Object.keys(message.headers).length ? message.headers : undefined,
        });
        if (Number(message.offset) >= end - 1) resolve();
      },
    }).catch(reject);
  });
  await consumer.disconnect();
  return records;
};

const same = (a, b) => a === b || (a && b && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0);

const source = kafkaFor(from);
const target = kafkaFor(to);

if (await endOf(target) !== 0) throw new Error(`the cluster's ${topic} isn't empty: not copying`);

const records = await readAll(source);
const counts = {};
for (const r of records) counts[r.key?.toString()] = (counts[r.key?.toString()] ?? 0) + 1;
console.log(`Read ${records.length} events:`, counts);

// Idempotent, so retries can't duplicate or reorder.
const producer = target.producer({ kafkaJS: { idempotent: true } });
await producer.connect();
// send() may change the objects it's given, so it gets copies and records stays as read.
for (let i = 0; i < records.length; i += 500) {
  await producer.send({ topic, messages: records.slice(i, i + 500).map(r => ({ ...r })) });
}
await producer.disconnect();

const copied = await readAll(target);
const bad = records.findIndex((r, i) => !copied[i] || !same(r.key, copied[i].key) || !same(r.value, copied[i].value)
  || r.timestamp !== copied[i].timestamp);
if (copied.length !== records.length || bad !== -1) {
  console.error(`MISMATCH: ${copied.length} copied of ${records.length}; first difference at offset ${bad}`);
  process.exit(1);
}
console.log(`Copied ${copied.length} events; each record's key, value and timestamp matches.`);
