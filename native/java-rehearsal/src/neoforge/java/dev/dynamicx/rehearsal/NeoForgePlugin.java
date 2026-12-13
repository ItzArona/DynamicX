package dev.dynamicx.rehearsal;

import net.neoforged.fml.ModList;
import net.neoforged.fml.common.Mod;
import net.neoforged.neoforge.common.NeoForge;
import net.neoforged.neoforge.event.RegisterCommandsEvent;

@Mod(Observer.MOD_ID)
public final class NeoForgePlugin {
    public NeoForgePlugin() {
        NeoForge.EVENT_BUS.addListener(NeoForgePlugin::register);
    }

    private static void register(RegisterCommandsEvent event) {
        String version = ModList.get().getModContainerById("neoforge").orElseThrow()
            .getModInfo().getVersion().toString();
        Observer.register(event.getDispatcher(), "neoforge", version,
            (entity, level) -> entity.saveWithFullMetadata(level.registryAccess()).toString());
    }
}
