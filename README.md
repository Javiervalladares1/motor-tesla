# Motor para Tesla

Página web que suena como un motor de combustión y sigue la velocidad del carro por GPS.

https://javiervalladares1.github.io/motor-tesla/

- `index.html`: pantalla, controles y lectura del GPS.
- `motor-worklet.js`: caja de cambios y síntesis del sonido (AudioWorklet).

Necesita HTTPS, o `localhost` para probarla:

    python3 -m http.server 8765 --bind 127.0.0.1
