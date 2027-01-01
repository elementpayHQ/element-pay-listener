const BlockStorage = require('./blockStorage');

/**
 * BackfillManager - Handles backfilling of missed events
 * Provides clean separation of backfill logic from the main listener
 */
class BackfillManager {
  constructor(contract, chainName) {
    this.contract = contract;
    this.blockStorage = new BlockStorage(chainName);
    this.chainName = chainName;
    this.lastSeenBlock = null; // Keep track of last seen block in memory
    this.busy = false; // one backfill at a time; later blocks are picked up by the next one
  }

  /**
   * Initialize the backfill manager by loading the last seen block
   * @returns {number|null} The last seen block number
   */
  initialize() {
    this.lastSeenBlock = this.blockStorage.loadLastSeenBlock();
    return this.lastSeenBlock;
  }

  /**
   * Handle a new block and perform backfill if needed
   * @param {number} currentBlock - The current block number
   * @param {Object} eventHandlers - Object containing event handler functions
   */
  async handleNewBlock(currentBlock, eventHandlers) {
    if (this.busy) return;
    this.busy = true;
    try {
      await this._advance(currentBlock, eventHandlers);
    } finally {
      this.busy = false;
    }
  }

  async _advance(currentBlock, eventHandlers) {
    // Check if we need to backfill using in-memory lastSeenBlock
    if (this.lastSeenBlock && currentBlock > this.lastSeenBlock) {
      const fromBlock = this.lastSeenBlock + 1;
      const toBlock = currentBlock;
      
      // Only backfill if there's actually a gap (more than 1 block difference)
      if (this.blockStorage.isValidBlockRange(fromBlock, toBlock) && fromBlock < toBlock) {
        // Keep the cursor where it was when anything in the range was not delivered.
        if (!(await this.performBackfill(fromBlock, toBlock, eventHandlers))) return;
      }
      // No backfill needed for consecutive blocks - this is normal operation
    }
    
    // Update in-memory lastSeenBlock and save to storage
    this.lastSeenBlock = currentBlock;
    this.blockStorage.saveLastSeenBlock(currentBlock);
  }

  /**
   * Perform the actual backfill operation
   * @param {number} fromBlock - Starting block number
   * @param {number} toBlock - Ending block number
   * @param {Object} eventHandlers - Object containing event handler functions
   */
  async performBackfill(fromBlock, toBlock, eventHandlers) {
    console.log(`🔍 Backfilling events from block ${fromBlock} to ${toBlock} for ${this.chainName}`);
    let delivered = true;
    
    try {
      // Backfill OrderCreated events
      if (eventHandlers.handleOrderCreated) {
        const createdEvents = await this.contract.queryFilter("OrderCreated", fromBlock, toBlock);
        console.log(`Found ${createdEvents.length} OrderCreated events during backfill`);
        for (const event of createdEvents) delivered = (await eventHandlers.handleOrderCreated(event)) && delivered;
      }

      // Backfill OrderSettled events
      if (eventHandlers.handleOrderSettled) {
        const settledEvents = await this.contract.queryFilter("OrderSettled", fromBlock, toBlock);
        console.log(`Found ${settledEvents.length} OrderSettled events during backfill`);
        for (const event of settledEvents) delivered = (await eventHandlers.handleOrderSettled(event)) && delivered;
      }

      // Backfill OrderRefunded events
      if (eventHandlers.handleOrderRefunded) {
        const refundedEvents = await this.contract.queryFilter("OrderRefunded", fromBlock, toBlock);
        console.log(`Found ${refundedEvents.length} OrderRefunded events during backfill`);
        for (const event of refundedEvents) delivered = (await eventHandlers.handleOrderRefunded(event)) && delivered;
      }
    } catch (err) {
      console.error(`Error during backfill for ${this.chainName}:`, err.message);
      return false;
    }
    return delivered;
  }

  /**
   * Get the current last seen block from memory
   * @returns {number|null} The last seen block number
   */
  getLastSeenBlock() {
    return this.lastSeenBlock;
  }

  /**
   * Manually clear the storage (useful for testing/reset)
   */
  clearStorage() {
    this.blockStorage.clearStorage();
  }
}

module.exports = BackfillManager;
