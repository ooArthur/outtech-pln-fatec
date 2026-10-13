const mongoose = require('mongoose');
const connect = require('./connect');

const COLLECTION_NAME = 'balances';
const OLD_INDEX_NAME = 'user_1';
const NEW_INDEX_NAME = 'user_1_unique';
const NEW_INDEX_KEY = { user: 1 };

function isNewIndexValid(index) {
  return (
    index.name === NEW_INDEX_NAME &&
    index.unique === true &&
    Object.keys(index.key).length === 1 &&
    index.key.user === 1 &&
    index.sparse !== true &&
    index.partialFilterExpression == null &&
    index.collation == null
  );
}

async function countDuplicateUsers(collection) {
  const [result] = await collection
    .aggregate([
      { $group: { _id: '$user', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $count: 'duplicateUserCount' },
    ])
    .toArray();
  return result?.duplicateUserCount ?? 0;
}

async function migrateBalanceUserIndex({ apply = false, db } = {}) {
  if (!db) {
    await connect();
    db = mongoose.connection.db;
  }
  if (!db) {
    throw new Error('MongoDB connection is not available');
  }

  const collectionExists = await db
    .listCollections({ name: COLLECTION_NAME }, { nameOnly: true })
    .hasNext();
  if (!collectionExists) {
    return {
      apply,
      collectionExists: false,
      duplicateUserCount: 0,
      blocked: false,
      oldIndexPresent: false,
      newIndexValid: false,
      createdNewIndex: false,
      droppedOldIndex: false,
      actions: [],
    };
  }

  const collection = db.collection(COLLECTION_NAME);
  let currentIndexes = await collection.listIndexes().toArray();
  const duplicateUserCount = await countDuplicateUsers(collection);
  const oldIndexPresent = currentIndexes.some((index) => index.name === OLD_INDEX_NAME);
  const newIndexValid = currentIndexes.some(isNewIndexValid);
  const blocked = duplicateUserCount > 0;
  const actions = blocked
    ? []
    : [
        ...(!newIndexValid ? [`create ${NEW_INDEX_NAME}`] : []),
        ...(oldIndexPresent ? [`drop ${OLD_INDEX_NAME}`] : []),
      ];

  if (!apply) {
    return {
      apply: false,
      collectionExists: true,
      duplicateUserCount,
      blocked,
      oldIndexPresent,
      newIndexValid,
      createdNewIndex: false,
      droppedOldIndex: false,
      actions,
    };
  }

  if (blocked) {
    throw new Error(
      `Refusing to create ${NEW_INDEX_NAME}: found ${duplicateUserCount} duplicated user keys`,
    );
  }

  let createdNewIndex = false;
  let droppedOldIndex = false;

  if (!newIndexValid) {
    await collection.createIndex(NEW_INDEX_KEY, { name: NEW_INDEX_NAME, unique: true });
    createdNewIndex = true;

    currentIndexes = await collection.listIndexes().toArray();
    if (!currentIndexes.some(isNewIndexValid)) {
      throw new Error(`New index ${NEW_INDEX_NAME} was not created with the expected definition`);
    }
  }

  if (oldIndexPresent) {
    await collection.dropIndex(OLD_INDEX_NAME);
    droppedOldIndex = true;
  }

  currentIndexes = await collection.listIndexes().toArray();
  const finalOldIndexPresent = currentIndexes.some((index) => index.name === OLD_INDEX_NAME);
  const finalNewIndexValid = currentIndexes.some(isNewIndexValid);
  if (!finalNewIndexValid || finalOldIndexPresent) {
    throw new Error('Balance user index migration verification failed');
  }

  return {
    apply: true,
    collectionExists: true,
    duplicateUserCount,
    blocked: false,
    oldIndexPresent: finalOldIndexPresent,
    newIndexValid: finalNewIndexValid,
    createdNewIndex,
    droppedOldIndex,
    actions,
  };
}

if (require.main === module) {
  migrateBalanceUserIndex({ apply: process.argv.includes('--apply') })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    })
    .catch((error) => {
      console.error('[migrate-balance-user-index] failed', error);
      process.exit(1);
    });
}

module.exports = {
  COLLECTION_NAME,
  OLD_INDEX_NAME,
  NEW_INDEX_NAME,
  NEW_INDEX_KEY,
  migrateBalanceUserIndex,
};
