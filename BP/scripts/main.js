import {
  world,
  system,
  EquipmentSlot,
  EntityComponentTypes,
  LiquidType,
  EntityDamageCause,
  GameMode,
  Player,
} from "@minecraft/server";

// Per-player data storage
const playerSafeData = new Map(); // player.id -> { location, dimensionId }
const activeRecoveries = new Map(); // player.id -> taskId

/**
 * Checks if a block is solid ground (not air, not liquid, blocks liquids)
 */
function isSolidGround(block) {
  if (!block || block.isAir || block.isLiquid) return false;
  // Water-logged blocks or non-full blocks might return false for liquid blocking,
  // but usually isLiquidBlocking is the best check for collision-enabled blocks.
  try {
    return block.isLiquidBlocking(LiquidType.Water);
  } catch {
    return true; // Fallback for blocks where this might fail
  }
}

/**
 * Checks if the space is passable for a player's body (2 blocks high)
 */
function isPassable(block) {
  if (!block || block.isAir) return true;
  if (block.isLiquid) return false;
  try {
    return !block.isLiquidBlocking(LiquidType.Water);
  } catch {
    return false;
  }
}

/**
 * Spiral search for the nearest safe spot
 */
function findBestSafeSpot(dimension, startPos, radius = 5) {
  const { x: cx, y: cy, z: cz } = startPos;
  const yOffsets = [0, 1, -1, 2, -2, 3, -3];

  for (let r = 0; r <= radius; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        // Only check the shell
        if (Math.abs(dx) !== r && Math.abs(dz) !== r && r !== 0) continue;

        for (const dy of yOffsets) {
          const checkX = Math.floor(cx + dx);
          const checkY = Math.floor(cy + dy);
          const checkZ = Math.floor(cz + dz);

          const ground = dimension.getBlock({
            x: checkX,
            y: checkY - 1,
            z: checkZ,
          });
          const body = dimension.getBlock({ x: checkX, y: checkY, z: checkZ });
          const head = dimension.getBlock({
            x: checkX,
            y: checkY + 1,
            z: checkZ,
          });

          if (
            ground &&
            isSolidGround(ground) &&
            body &&
            isPassable(body) &&
            head &&
            isPassable(head)
          ) {
            return { x: checkX + 0.5, y: checkY, z: checkZ + 0.5 };
          }
        }
      }
    }
  }
  return null;
}

/**
 *
 * @param {import("@minecraft/server").Dimension} dim
 * @param {import("@minecraft/server").Vector3} loc
 */
function isVoid(dim, loc) {
  // console.warn(`Checking void for dim: ${dim.id}, y: ${loc.y}`);
  if (dim.id.includes("overworld") && loc.y < -64) return true;
  if (dim.id.includes("nether") && loc.y < 0) return true;
  if (dim.id.includes("the_end") && loc.y < 0) return true;
  return false;
}

/**
 * Staggered safe spot tracking (1Hz per player)
 */
system.runInterval(() => {
  const allPlayers = world.getAllPlayers();
  for (const player of allPlayers) {
    try {
      // ignore invincible modes
      if (
        [GameMode.Spectator, GameMode.Creative].includes(player.getGameMode())
      )
        continue;
      // check if the player is in the void
      const loc = player.location;
      const dim = player.dimension;
      if (isVoid(dim, loc)) {
        checkAndStartRecovery(player);
        continue;
      }
      // Only track if on ground and not currently being recovered
      if (player.isOnGround && !activeRecoveries.has(player.id)) {
        const blockBelow = player.dimension.getBlock({
          x: loc.x,
          y: loc.y - 0.1,
          z: loc.z,
        });

        if (blockBelow && isSolidGround(blockBelow)) {
          playerSafeData.set(player.id, {
            location: { x: loc.x, y: loc.y, z: loc.z },
            dimensionId: player.dimension.id,
          });
        }
      }
    } catch {}
  }
}, 8); // 8 ticks = 0.4 second

/**
 * Event-based void detection
 */
world.afterEvents.entityHurt.subscribe((event) => {
  const { hurtEntity, damageSource } = event;
  if (
    hurtEntity.typeId !== "minecraft:player" ||
    damageSource.cause !== EntityDamageCause.void
  )
    return;
  if (activeRecoveries.has(hurtEntity.id)) return;

  // Check for totem before cancelling
  if (hasVoidTotem(hurtEntity)) {
    // event.cancel = true;
    system.run(() => {
      checkAndStartRecovery(hurtEntity);
    });
  }
});

/**
 * Helper to check for totem without consuming it
 */
function hasVoidTotem(player) {
  const equippable = player.getComponent(EntityComponentTypes.Equippable);
  if (!equippable) return false;

  const mainHand = equippable.getEquipment(EquipmentSlot.Mainhand);
  const offHand = equippable.getEquipment(EquipmentSlot.Offhand);

  return (
    mainHand?.typeId === "voidtotem:void_totem" ||
    offHand?.typeId === "voidtotem:void_totem"
  );
}

/**
 * Check for Void Totem and initiate recovery
 * @param {Player} player
 */
function checkAndStartRecovery(player) {
  const equippable = player.getComponent(EntityComponentTypes.Equippable);
  if (!equippable) return;

  const mainHand = equippable.getEquipment(EquipmentSlot.Mainhand);
  const offHand = equippable.getEquipment(EquipmentSlot.Offhand);

  let slot = null;
  if (mainHand?.typeId === "voidtotem:void_totem")
    slot = EquipmentSlot.Mainhand;
  else if (offHand?.typeId === "voidtotem:void_totem")
    slot = EquipmentSlot.Offhand;

  if (slot) {
    // 1. Consume Totem
    equippable.setEquipment(slot, undefined);

    // 2. Initial Effects
    player.addEffect("resistance", 100, {
      amplifier: 255,
      showParticles: false,
    });
    player.addEffect("slowness", 100, { amplifier: 255, showParticles: false });

    // 3. Initial Teleport
    const safeData = playerSafeData.get(player.id);
    const targetDimId = safeData ? safeData.dimensionId : player.dimension.id;
    const targetPos = safeData
      ? safeData.location
      : { x: player.location.x, y: 100, z: player.location.z };

    // Handle dimension mismatch if player changed dimension while falling
    if (player.dimension.id !== targetDimId) {
      // dimension shifting is tricky in Script API, for now we assume same dimension or use world spawn
      // but usually safeData is dimension-specific.
    }

    player.teleport(targetPos, { dimension: world.getDimension(targetDimId) });

    // 4. Start polling for chunk load and safety
    const recoveryTask = system.runInterval(() => {
      pollRecovery(player, targetPos);
    }, 5);

    activeRecoveries.set(player.id, recoveryTask);

    // 5. Visuals & Sound
    player.onScreenDisplay.setTitle("§6Void Totem's Blessing!");
    system.runTimeout(() => {
      player.playSound("random.totem", { volume: 1.0, pitch: 1.0 });
      player.dimension.spawnParticle("minecraft:totem_particle", targetPos);
      player.runCommand("camerashake add @s 0.15 0.8");
    }, 2);
  }
}

/**
 * Poll for chunk load and finalize teleportation
 */
function pollRecovery(player, originalTarget) {
  try {
    const block = player.dimension.getBlock(originalTarget);
    if (block) {
      // Chunk is loaded
      const taskId = activeRecoveries.get(player.id);
      system.clearRun(taskId);
      activeRecoveries.delete(player.id);

      // Safety Scan
      let finalPos = findBestSafeSpot(player.dimension, originalTarget);

      if (finalPos) {
        player.teleport(finalPos);
        player.removeEffect("resistance");
        player.removeEffect("slowness");
        player.addEffect("regeneration", 400, { amplifier: 1 });
        player.addEffect("fire_resistance", 800);
      } else {
        // Fail-safe: Levitation
        player.teleport({ x: originalTarget.x, y: 100, z: originalTarget.z });
        player.removeEffect("resistance");
        player.removeEffect("slowness");
        player.addEffect("levitation", 600, { amplifier: 1 }); // 30 seconds
        player.sendMessage(
          "§cNo safe ground found! Maintaining levitation for 30s."
        );
      }
    }
  } catch (e) {
    // Continue polling if getBlock fails due to unloaded chunk
  }
}

// Cleanup on player leave
world.beforeEvents.playerLeave.subscribe((event) => {
  const taskId = activeRecoveries.get(event.player.id);
  if (taskId) {
    system.clearRun(taskId);
    activeRecoveries.delete(event.player.id);
  }
  playerSafeData.delete(event.player.id);
});
