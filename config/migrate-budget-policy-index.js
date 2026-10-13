const mongoose = require('mongoose');
const connect = require('./connect');

const COLLECTION_NAME = 'budgetpolicies';
const OLD_INDEX_NAME = 'scope_1_tenantId_1_userId_1';
const NEW_INDEX_NAME = 'scope_1_tenantId_1_userId_1_groupId_1';
const NEW_INDEX_KEY = { scope: 1, tenantId: 1, userId: 1, groupId: 1 };

function isNewIndexValid(index) {
  const expectedEntries = Object.entries(NEW_INDEX_KEY);
  return (
    index.name === NEW_INDEX_NAME &&
    index.unique === true &&
    Object.keys(index.key).length === expectedEntries.length &&
    expectedEntries.every(([field, direction]) => index.key[field] === direction)
  );
}

async function migrateBudgetPolicyIndex({ apply = false, db } = {}) {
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
      oldIndexPresent: false,
      newIndexValid: false,
      createdNewIndex: false,
      droppedOldIndex: false,
      actions: [],
    };
  }

  const collection = db.collection(COLLECTION_NAME);
  let indexes = await collection.listIndexes().toArray();
  const oldIndexPresent = indexes.some((index) => index.name === OLD_INDEX_NAME);
  const newIndexValid = indexes.some(isNewIndexValid);
  const actions = [
    ...(!newIndexValid ? [`create ${NEW_INDEX_NAME}`] : []),
    ...(oldIndexPresent ? [`drop ${OLD_INDEX_NAME}`] : []),
  ];

  if (!apply) {
    return {
      apply: false,
      collectionExists: true,
      oldIndexPresent,
      newIndexValid,
      createdNewIndex: false,
      droppedOldIndex: false,
      actions,
    };
  }

  let createdNewIndex = false;
  let droppedOldIndex = false;

  if (!newIndexValid) {
    await collection.createIndex(NEW_INDEX_KEY, { name: NEW_INDEX_NAME, unique: true });
    createdNewIndex = true;

    indexes = await collection.listIndexes().toArray();
    if (!indexes.some(isNewIndexValid)) {
      throw new Error(`New index ${NEW_INDEX_NAME} was not created with the expected definition`);
    }
  }

  if (oldIndexPresent) {
    await collection.dropIndex(OLD_INDEX_NAME);
    droppedOldIndex = true;
  }

  indexes = await collection.listIndexes().toArray();
  const finalOldIndexPresent = indexes.some((index) => index.name === OLD_INDEX_NAME);
  const finalNewIndexValid = indexes.some(isNewIndexValid);
  if (!finalNewIndexValid || finalOldIndexPresent) {
    throw new Error('Budget policy index migration verification failed');
  }

  return {
    apply: true,
    collectionExists: true,
    oldIndexPresent: finalOldIndexPresent,
    newIndexValid: finalNewIndexValid,
    createdNewIndex,
    droppedOldIndex,
    actions,
  };
}

if (require.main === module) {
  migrateBudgetPolicyIndex({ apply: process.argv.includes('--apply') })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    })
    .catch((error) => {
      console.error('[migrate-budget-policy-index] failed', error);
      process.exit(1);
    });
}

module.exports = {
  COLLECTION_NAME,
  OLD_INDEX_NAME,
  NEW_INDEX_NAME,
  NEW_INDEX_KEY,
  migrateBudgetPolicyIndex,
};
