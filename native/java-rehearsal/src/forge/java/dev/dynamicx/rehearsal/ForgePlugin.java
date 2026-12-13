package dev.dynamicx.rehearsal;

import net.minecraftforge.common.MinecraftForge;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.fml.ModList;
import net.minecraftforge.fml.common.Mod;

@Mod(Observer.MOD_ID)
public final class ForgePlugin {
    public ForgePlugin() {
        MinecraftForge.EVENT_BUS.addListener(ForgePlugin::register);
    }

    private static void register(RegisterCommandsEvent event) {
        String version = ModList.get().getModContainerById("forge").orElseThrow()
            .getModInfo().getVersion().toString();
        Observer.register(event.getDispatcher(), "forge", version,
            (entity, level) -> entity.saveWithFullMetadata().toString());
    }
}
